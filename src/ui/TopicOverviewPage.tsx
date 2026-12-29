import { computed, effect, Scroll, signal, Text, untracked, View, windowSize } from "nsh";
import { Input } from "nsh/base";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldLabel,
  Separator,
  Spinner,
  Switch,
  Textarea,
  toast,
} from "nsh-shadcn";

import type {
  DelegatedAcceptanceState,
  DelegatedTaskRecord,
  EnvironmentId,
  ProjectId,
  RuntimeMode,
  ThreadId,
  TopicDetail,
  TopicLeadMode,
  TopicMemoryEntry,
  TopicMemoryHistoryRecord,
  TopicMemoryKind,
  TopicShell,
  TurnItemId,
} from "../contracts";
import type { ClientRegistry } from "../runtime";
import { statusMarkStyle } from "./cgearTheme";
import { DelegatedResultCard } from "./DelegatedResultCard";
import { UiIcon } from "./icons";
import { describeError, dispatchChecked, environmentById } from "./logic";
import { CompactSelect, UiErrorBanner } from "./primitives";
import {
  buildTopicWorkerDag,
  buildTopicWorkerWaveGroups,
  displayWorkerRole,
  mapWorkerStatus,
  shouldShowStatusPill,
  type TopicDagNode,
} from "./topicDagLogic";
import {
  allowedWorkerCeilingModes,
  formatLeadModeLabel,
  formatMemoryKindLabel,
  formatRuntimeCeilingLabel,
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

const MEMORY_KINDS: readonly TopicMemoryKind[] = [
  "decision",
  "constraint",
  "fact",
  "open_question",
];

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

  const leadProvider = computed(() => {
    const s = store();
    const leadThread =
      leadThreadDetail()?.thread ??
      s?.threads().find((t) => t.id === liveTopic().leadThreadId);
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
  const leadThreadShell = computed(() => {
    const s = store();
    if (!s) return null;
    return s.threads().find((t) => t.id === liveTopic().leadThreadId) ?? null;
  });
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
    for (const entry of props.registry.getTopicPendingAttention(
      props.environmentId,
      liveTopic().id,
    )) {
      map.set(entry.item.threadId, (map.get(entry.item.threadId) ?? 0) + 1);
    }
    return map;
  });
  const workerDag = computed(() =>
    buildTopicWorkerDag({
      topic: liveTopic(),
      leadThread: leadThreadShell(),
      workers: workers(),
      attentionItems: props.registry
        .getTopicPendingAttention(props.environmentId, liveTopic().id)
        .map((e) => e.item),
      projectTitlesByThread: multiRepoProjectTitleByThread(),
    }),
  );
  const viewportWidth = computed(() => windowSize().width);
  const showSecondaryMeta = computed(() => viewportWidth() >= 520);
  const workerWaveGroups = computed(() =>
    buildTopicWorkerWaveGroups(workerDag(), viewportWidth()),
  );

  const renderDagNode = (node: TopicDagNode) => {
    const roleLabel = displayWorkerRole(node.role);
    const showStatus = shouldShowStatusPill(node.status, node.needsYou);
    const isLead = node.kind === "lead";
    return (
      <View
        role="button"
        focusable
        testID={`topic-dag-node-${node.threadId}`}
        onPress={() => {
          if (isLead) {
            props.onBackToChat?.();
          } else {
            props.onOpenWorkerThread?.(node.threadId);
          }
        }}
        class="group min-w-0 w-full flex-row items-center gap-2 overflow-hidden rounded-md px-2 py-1.5 hover:bg-accent/50"
        classList={{
          "bg-destructive/10 hover:bg-destructive/15": node.needsYou,
          "bg-accent/40": !node.needsYou && node.status === "running",
        }}
      >
        <If when={!isLead}>
          <View
            class="size-2 shrink-0 rounded-full"
            style={statusMarkStyle(props.registry.themeStyle())}
            classList={{
              "bg-destructive": node.needsYou || node.status === "failed",
              "bg-primary": !node.needsYou && node.status === "running",
              "bg-emerald-500/70": !node.needsYou && node.status === "completed",
              "bg-muted-foreground/50": !node.needsYou && node.status === "idle",
            }}
          />
        </If>
        <Text
          testID={`topic-dag-node-title-${node.threadId}`}
          class="min-w-0 flex-1 truncate text-xs text-foreground"
          classList={{
            "font-semibold": isLead,
            "font-medium": !isLead,
          }}
        >
          {node.label}
        </Text>
        <View class="shrink-0 flex-row items-center gap-1.5">
          <If when={showSecondaryMeta() && roleLabel !== null}>
            <Text class="max-w-[96px] truncate text-[11px] text-muted-foreground">
              {roleLabel ?? ""}
            </Text>
          </If>
          <If when={showSecondaryMeta() && node.projectTitle !== undefined}>
            <Text class="max-w-[96px] truncate text-[11px] text-muted-foreground/80">
              {node.projectTitle ?? ""}
            </Text>
          </If>
          <If when={showStatus}>
            <View testID={`topic-dag-node-badge-${node.threadId}`} class="shrink-0">
              <Badge
                variant={node.needsYou || node.status === "failed" ? "destructive" : "default"}
                label={node.needsYou ? `Needs You (${node.attentionCount})` : node.status}
              />
            </View>
          </If>
        </View>
      </View>
    );
  };

  return (
    <Scroll class="flex-1 bg-background" testID="topic-overview-page">
      <View class="mx-auto flex w-full max-w-4xl flex-col gap-5 px-6 py-5">
        <If when={loadError() !== null}>
          <UiErrorBanner message={loadError()} />
        </If>
        <If when={rolloverError() !== null}>
          <UiErrorBanner message={rolloverError()} />
        </If>

        {/* Topic quick actions bar */}
        <View class="flex-row items-center justify-between gap-2">
          <View class="flex-row items-center gap-2 min-w-0">
            <Text class="truncate text-sm font-semibold text-foreground">{liveTopic().title}</Text>
            <If when={liveTopic().status === "archived" || Boolean(liveTopic().archivedAt)}>
              <Badge variant="outline" label="Archived" />
            </If>
          </View>
          <View class="flex-row items-center gap-2 shrink-0">
            <If when={liveTopic().status === "archived" || Boolean(liveTopic().archivedAt)}>
              <Button
                variant="outline"
                size="xs"
                label={restoreBusy() ? "Restoring..." : "Restore Topic"}
                disabled={restoreBusy()}
                testID="topic-overview-restore"
                onPress={() => void handleRestoreTopic()}
              />
            </If>
            <Button
              variant="outline"
              size="xs"
              label={
                exportBusy()
                  ? "Exporting..."
                  : boundProjects().length === 0
                    ? "Bind a project to export"
                    : "Export Markdown"
              }
              disabled={exportBusy() || boundProjects().length === 0}
              testID="topic-overview-export-md"
              onPress={() => void handleExportMarkdown()}
            />
          </View>
        </View>

        {/* Section 1: Workers (List | Graph DAG) */}
        <View
          class="min-w-0 flex flex-col gap-3 border-b border-border/60 pb-5"
          testID="topic-workers-section"
        >
          <View class="flex-row flex-wrap items-center justify-between gap-2">
            <View class="flex-row items-center gap-2">
              <Text class="text-sm font-semibold text-foreground">Workers</Text>
              <Text class="text-xs tabular-nums text-muted-foreground">{`${workers().length}`}</Text>
              <Text class="text-[11px] text-muted-foreground/70">
                {`· Epoch ${leadThreadShell()?.sessionEpoch ?? 1}`}
              </Text>
            </View>
            <View class="flex-row flex-wrap items-center gap-1.5">
              <View class="flex-row items-center rounded-md border border-border/70 bg-muted/40 p-0.5">
                <Button
                  variant={workersViewMode() === "list" ? "secondary" : "ghost"}
                  size="xs"
                  label="List"
                  testID="topic-workers-view-list"
                  class="h-5 px-2 text-[11px]"
                  onPress={() => workersViewMode.set("list")}
                />
                <Button
                  variant={workersViewMode() === "dag" ? "secondary" : "ghost"}
                  size="xs"
                  label="Graph"
                  testID="topic-workers-view-dag"
                  class="h-5 px-2 text-[11px]"
                  onPress={() => workersViewMode.set("dag")}
                />
              </View>
              <Button
                variant="outline"
                size="xs"
                label={rolloverBusy() ? "Rolling over…" : "Rollover Session"}
                disabled={!canRolloverLead() || rolloverBusy()}
                testID="topic-rollover-session"
                class="h-6 px-2 text-[11px]"
                onPress={() => void handleRolloverSession()}
              />
              <If when={props.onBackToChat !== undefined}>
                <Button
                  variant="ghost"
                  size="xs"
                  label="Back to Lead Chat"
                  class="h-6 px-2 text-[11px]"
                  onPress={props.onBackToChat}
                />
              </If>
            </View>
          </View>

          <If when={workersViewMode() === "list"}>
            <View class="min-w-0 flex flex-col" testID="topic-workers-list">
              <If when={workers().length === 0}>
                <Text class="py-1 text-xs text-muted-foreground">
                  No delegated Workers yet. Ask the Lead Coordinator in Chat to delegate implementation or research tasks.
                </Text>
              </If>
              <Each of={workers()} key={(task) => task.taskId}>
                {(task, idx) => {
                  const status = computed(() => mapWorkerStatus(task().status));
                  const attnCount = computed(() => {
                    const explicit = topicAttentionByThread().get(task().childThreadId) ?? 0;
                    if (explicit > 0) return explicit;
                    return task().hasPendingApproval || task().hasPendingQuestion ? 1 : 0;
                  });
                  const needsYou = computed(() => attnCount() > 0);
                  const roleLabel = computed(() => displayWorkerRole(task().role));
                  const projectTitle = computed(() =>
                    multiRepoProjectTitleByThread().get(task().childThreadId),
                  );
                  const showStatus = computed(() => shouldShowStatusPill(status(), needsYou()));
                  return (
                    <View class="min-w-0 flex-col">
                      <If when={idx() > 0}>
                        <View class="mx-2 h-px bg-border/40" />
                      </If>
                      <View
                        testID={`topic-worker-row-${task().childThreadId}`}
                        role="button"
                        focusable
                        onPress={() => props.onOpenWorkerThread?.(task().childThreadId)}
                        class="group min-w-0 w-full flex-row items-center gap-2 overflow-hidden rounded-md px-2.5 py-2 hover:bg-accent/50"
                        classList={{
                          "bg-destructive/10 hover:bg-destructive/15": needsYou(),
                          "bg-accent/40": !needsYou() && status() === "running",
                        }}
                      >
                        <View
                          class="size-2 shrink-0 rounded-full"
                          style={statusMarkStyle(props.registry.themeStyle())}
                          classList={{
                            "bg-destructive": needsYou() || status() === "failed",
                            "bg-primary": !needsYou() && status() === "running",
                            "bg-emerald-500/70": !needsYou() && status() === "completed",
                          }}
                        />
                        <Text class="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                          {task().title || task().role || task().childThreadId}
                        </Text>
                        <View class="shrink-0 flex-row items-center gap-2">
                          <If when={showSecondaryMeta() && roleLabel() !== null}>
                            <Text class="max-w-[96px] truncate text-[11px] text-muted-foreground">
                              {roleLabel() ?? ""}
                            </Text>
                          </If>
                          <If when={showSecondaryMeta() && projectTitle() !== undefined}>
                            <Text class="max-w-[96px] truncate text-[11px] text-muted-foreground/80">
                              {projectTitle() ?? ""}
                            </Text>
                          </If>
                          <If when={showStatus()}>
                            <Badge
                              variant={
                                needsYou() || status() === "failed" ? "destructive" : "default"
                              }
                              label={needsYou() ? `Needs You (${attnCount()})` : status()}
                            />
                          </If>
                          <UiIcon
                            name="chevronRight"
                            class="size-3 shrink-0 tint-muted-foreground/60"
                          />
                        </View>
                      </View>
                      <DelegatedResultCard
                        task={task}
                        busy={() => acceptanceBusyTaskId() !== null}
                        onDecide={(state) => void recordUserAcceptance(task(), state)}
                        onOpenSource={props.onOpenLeadMessage}
                      />
                    </View>
                  );
                }}
              </Each>
            </View>
          </If>

          <If when={workersViewMode() === "dag"}>
            <View testID="topic-workers-dag" class="min-w-0 w-full flex flex-col overflow-hidden">
              <If when={workerWaveGroups().lead !== null}>
                {() => {
                  const lead = () => workerWaveGroups().lead!;
                  const hasWaves = () => workerWaveGroups().waves.length > 0;
                  return (
                    <View class="min-w-0 w-full flex-row items-stretch">
                      <View class="relative w-[21px] shrink-0">
                        <If when={hasWaves()}>
                          <View
                            class="absolute bottom-0 w-px bg-border"
                            style={{ left: 10, top: 14 }}
                            testID="topic-dag-connector-lead-spine"
                          />
                        </If>
                        <View
                          class="absolute size-[9px] rounded-full"
                          style={{ left: 6, top: 9, ...statusMarkStyle(props.registry.themeStyle()) }}
                          classList={{
                            "bg-destructive": lead().needsYou || lead().status === "failed",
                            "bg-primary": !lead().needsYou && lead().status === "running",
                            "bg-muted-foreground/50":
                              !lead().needsYou &&
                              lead().status !== "running" &&
                              lead().status !== "failed",
                          }}
                        />
                      </View>
                      <View class="min-w-0 flex-1 pb-1">
                        {renderDagNode(lead())}
                      </View>
                    </View>
                  );
                }}
              </If>

              <If when={workerWaveGroups().waves.length === 0}>
                <Text class="pl-7 pt-1 text-xs text-muted-foreground">
                  No delegated Workers yet. Ask the Lead Coordinator in Chat to delegate implementation or research tasks.
                </Text>
              </If>

              <Each of={workerWaveGroups().waves} key={(wave) => `wave-${wave.index}`}>
                {(wave, waveIdx) => {
                  const isLast = () => waveIdx() === workerWaveGroups().waves.length - 1;
                  return (
                    <View
                      class="min-w-0 w-full flex-row items-stretch"
                      testID={`topic-dag-wave-${wave().index}`}
                    >
                      {/* Main continuous vertical spine + overlaid junction dot + horizontal elbow */}
                      <View
                        class="relative w-[21px] shrink-0"
                        testID={`topic-dag-connector-junction-${wave().index}`}
                      >
                        <View
                          class="absolute top-0 w-px bg-border"
                          style={isLast() ? { left: 10, height: 14 } : { left: 10, bottom: 0 }}
                          testID={`topic-dag-connector-spine-${wave().index}`}
                        />
                        <View
                          class="absolute right-0 h-px bg-border"
                          style={{ left: 10, top: 13 }}
                          testID={`topic-dag-connector-elbow-${wave().index}`}
                        />
                        <View
                          class="absolute size-[7px] rounded-full bg-border"
                          style={{ left: 7, top: 10 }}
                          testID={`topic-dag-connector-dot-${wave().index}`}
                        />
                      </View>

                      {/* Sequential single worker */}
                      <If when={wave().layout === "single"}>
                        <View class="min-w-0 flex-1 pb-0.5">
                          {renderDagNode(wave().nodes[0]!)}
                        </View>
                      </If>

                      {/* Parallel fork (2-3 siblings on wide viewports): horizontal branch bar into columns */}
                      <If when={wave().layout === "columns"}>
                        <View
                          class="min-w-0 flex-1 flex-row items-start pb-1"
                          testID={`topic-dag-connector-fork-${wave().index}`}
                        >
                          <Each of={wave().nodes} key={(node) => node.id}>
                            {(node, siblingIdx) => {
                              const hasNext = () => siblingIdx() < wave().nodes.length - 1;
                              return (
                                <View class="min-w-0 flex-1 flex-col">
                                  <View class="relative w-full" style={{ height: 24 }}>
                                    <View
                                      class="absolute left-0 h-px bg-border"
                                      style={{ top: 13, width: 12 }}
                                      testID={
                                        siblingIdx() === 0
                                          ? `topic-dag-connector-fork-bar-${wave().index}`
                                          : undefined
                                      }
                                    />
                                    <If when={hasNext()}>
                                      <View
                                        class="absolute right-0 h-px bg-border"
                                        style={{ left: 12, top: 13 }}
                                      />
                                    </If>
                                    <View
                                      class="absolute bottom-0 w-px bg-border"
                                      style={{ left: 11, top: 14 }}
                                    />
                                  </View>
                                  <View
                                    class="min-w-0 w-full"
                                    classList={{ "pr-2": hasNext() }}
                                  >
                                    {renderDagNode(node())}
                                  </View>
                                </View>
                              );
                            }}
                          </Each>
                        </View>
                      </If>

                      {/* Parallel fork (narrow viewports or 4+ siblings): vertical sub-rail to preserve title width */}
                      <If when={wave().layout === "rail"}>
                        <View
                          class="min-w-0 flex-1 flex-col pb-1"
                          testID={`topic-dag-connector-fork-${wave().index}`}
                        >
                          <Each of={wave().nodes} key={(node) => node.id}>
                            {(node, siblingIdx) => {
                              const hasPrev = () => siblingIdx() > 0;
                              const hasNext = () => siblingIdx() < wave().nodes.length - 1;
                              return (
                                <View class="min-w-0 w-full flex-row items-stretch">
                                  <View class="relative w-3 shrink-0">
                                    <If when={hasPrev() || hasNext()}>
                                      <View
                                        class="absolute w-px bg-border"
                                        style={
                                          !hasPrev()
                                            ? { left: 0, top: 13, bottom: 0 }
                                            : hasNext()
                                              ? { left: 0, top: 0, bottom: 0 }
                                              : { left: 0, top: 0, height: 14 }
                                        }
                                      />
                                    </If>
                                    <View
                                      class="absolute left-0 right-0 h-px bg-border"
                                      style={{ top: 13 }}
                                      testID={
                                        siblingIdx() === 0
                                          ? `topic-dag-connector-rail-arm-${wave().index}`
                                          : undefined
                                      }
                                    />
                                  </View>
                                  <View class="min-w-0 flex-1 pb-0.5 pl-0.5">
                                    {renderDagNode(node())}
                                  </View>
                                </View>
                              );
                            }}
                          </Each>
                        </View>
                      </If>
                    </View>
                  );
                }}
              </Each>
            </View>
          </If>
        </View>

        {/* Section 2: Topic Brief & Memory */}
        <Card>
          <CardHeader class="flex-row items-center justify-between pb-3">
            <View class="flex-row items-center gap-2">
              <CardTitle title="Topic Brief" />
              <Badge variant="outline" label={`rev ${liveTopic().briefRevision}`} />
            </View>
            <View class="flex-row items-center gap-2">
              <If when={briefDirty()}>
                <Button
                  variant="ghost"
                  size="sm"
                  label="Discard"
                  disabled={briefSaving() || briefReloading()}
                  onPress={discardBriefLocal}
                />
              </If>
              <Button
                size="sm"
                label={briefSaving() ? "Saving..." : "Save Brief"}
                disabled={briefSaving() || briefReloading() || !briefDirty()}
                onPress={() => void saveBrief()}
                testID="topic-brief-save"
              />
            </View>
          </CardHeader>
          <CardContent class="flex flex-col gap-3">
            <If when={briefRemoteConflict() || briefError() !== null}>
              <Alert variant="destructive">
                <View class="flex-col gap-2">
                  <AlertDescription
                    description={
                      briefError() !== null
                        ? isOptimisticLockConflict(briefError())
                          ? `Brief revision conflict (${briefError()}). Reload latest or rebase your draft onto the latest revision.`
                          : briefError() ?? ""
                        : `Brief was updated remotely (rev ${liveTopic().briefRevision} vs draft rev ${briefBaseRevision()}). Saving will fail until reloaded or rebased.`
                    }
                  />
                  <If when={briefRemoteConflict() || isOptimisticLockConflict(briefError())}>
                    <View class="flex-row flex-wrap items-center gap-2">
                      <Button
                        variant="outline"
                        size="xs"
                        label={briefReloading() ? "Reloading..." : "Reload latest"}
                        disabled={briefReloading() || briefSaving()}
                        onPress={() => void reloadLatestBrief("replace")}
                        testID="topic-brief-reload"
                      />
                      <Button
                        variant="ghost"
                        size="xs"
                        label="Keep draft on latest rev"
                        disabled={briefReloading() || briefSaving()}
                        onPress={() => void reloadLatestBrief("rebase")}
                        testID="topic-brief-rebase"
                      />
                    </View>
                  </If>
                </View>
              </Alert>
            </If>
            <Textarea
              class="min-h-32 text-xs font-mono"
              placeholder="Write the authoritative Topic Brief..."
              value={briefDraft()}
              onChange={({ value }) => {
                if (!briefDirty()) {
                  briefBaseRevision.set(liveTopic().briefRevision);
                }
                briefDraft.set(value);
                briefDirty.set(value !== liveTopic().briefMd || liveTopic().briefRevision !== briefBaseRevision());
              }}
              testID="topic-brief-textarea"
            />

            <Separator />

            <View class="flex-row items-center justify-between">
              <View class="flex-row items-center gap-2">
                <Text class="text-sm font-semibold text-foreground">Topic Memory</Text>
                <Badge variant="secondary" label={`${visibleMemories().length}`} />
                <If when={loading()}>
                  <Spinner class="size-3.5 text-muted-foreground" />
                </If>
              </View>
              <View class="flex-row items-center gap-2">
                <Button
                  variant="ghost"
                  size="sm"
                  label={showSuperseded() ? "Hide Superseded" : "Show Superseded"}
                  onPress={() => showSuperseded.set(!showSuperseded())}
                />
                <Button
                  size="sm"
                  label="+ Add Memory"
                  onPress={openCreateMemory}
                  testID="topic-memory-add"
                />
              </View>
            </View>

            <If when={visibleMemories().length === 0}>
              <Text class="text-xs text-muted-foreground">
                No memory entries yet. Add durable decisions, constraints, or facts here.
              </Text>
            </If>
            <View class="flex flex-col gap-2">
              <Each of={visibleMemories()} key={(entry) => entry.id}>
                {(entry) => (
                  <View class="flex flex-col gap-2 rounded-md border border-border p-3">
                    <View class="flex-row items-center justify-between gap-2">
                      <View class="flex-1 flex-row items-center gap-1.5 flex-wrap">
                        <Text class="text-xs font-semibold text-foreground">{entry().slug}</Text>
                        <Badge variant="outline" label={formatMemoryKindLabel(entry().kind)} />
                        <Badge variant="secondary" label={`rev ${entry().revision}`} />
                        <If when={entry().projectId}>
                          {(projectId) => (
                            <Badge
                              variant="outline"
                              label={projectTitleById().get(projectId()) ?? projectId()}
                            />
                          )}
                        </If>
                        <If when={entry().locked}>
                          <Badge variant="default" label="Locked" />
                        </If>
                        <If when={entry().status === "superseded"}>
                          <Badge variant="destructive" label="Superseded" />
                        </If>
                      </View>
                      <View class="shrink-0 flex-row items-center gap-1">
                        <Button variant="ghost" size="xs" label="History" onPress={() => void openHistory(entry())} />
                        <Button variant="ghost" size="xs" label="Edit" onPress={() => openEditMemory(entry())} />
                        <Button
                          variant="ghost"
                          size="xs"
                          label={entry().locked ? "Unlock" : "Lock"}
                          onPress={() => void toggleMemoryLock(entry())}
                        />
                        <Button
                          variant="ghost"
                          size="xs"
                          label={entry().status === "active" ? "Supersede" : "Restore"}
                          onPress={() => void supersedeOrRestoreMemory(entry())}
                        />
                      </View>
                    </View>
                    <Text class="text-xs text-foreground">{entry().content}</Text>
                  </View>
                )}
              </Each>
            </View>
          </CardContent>
        </Card>

        {/* Section 3: Scope & Sessions */}
        <Card>
          <CardHeader class="pb-3">
            <CardTitle title="Scope & Sessions" />
          </CardHeader>
          <CardContent class="flex flex-col gap-4">
            <If when={scopeError() !== null}>
              <UiErrorBanner message={scopeError()} />
            </If>

            <View class="flex flex-col gap-2">
              <Text class="text-xs font-medium text-foreground">Bound Projects</Text>
              <If when={boundProjects().length === 0}>
                <Text class="text-xs text-muted-foreground">No projects linked yet.</Text>
              </If>
              <Each of={boundProjects()} key={(b) => b.projectId}>
                {(binding) => {
                  const projTitle = computed(
                    () =>
                      allUserProjects().find((p) => p.id === binding().projectId)?.title ??
                      binding().projectId,
                  );
                  const isMulti = computed(() => boundProjects().length >= 2);
                  const noteDraft = signal(binding().note);
                  let lastSyncedNote = binding().note;
                  effect(() => {
                    const serverNote = binding().note;
                    if (serverNote !== lastSyncedNote) {
                      lastSyncedNote = serverNote;
                      noteDraft.set(serverNote);
                    }
                  });
                  const noteDirty = computed(() => noteDraft().trim() !== binding().note.trim());
                  return (
                    <View class="flex flex-col gap-1.5 rounded-md border border-border px-3 py-2">
                      <View class="flex-row items-center justify-between gap-2">
                        <View class="flex-row items-center gap-2 min-w-0">
                          <Text class="truncate text-xs font-medium text-foreground">
                            {projTitle()}
                          </Text>
                          <If when={binding().isPrimary}>
                            <Badge variant="secondary" label="Primary" />
                          </If>
                        </View>
                        <View class="flex-row items-center gap-1 shrink-0">
                          <If when={isMulti() && !binding().isPrimary}>
                            <Button
                              variant="outline"
                              size="xs"
                              label="Set Primary"
                              disabled={scopeBusy()}
                              testID={`topic-overview-set-primary-${binding().projectId}`}
                              onPress={() =>
                                void updateProjectBinding(
                                  binding().projectId,
                                  true,
                                  noteDraft(),
                                )
                              }
                            />
                          </If>
                          <Button
                            variant="ghost"
                            size="xs"
                            label="Unlink"
                            disabled={scopeBusy()}
                            onPress={() => void unlinkProject(binding().projectId)}
                          />
                        </View>
                      </View>
                      <If when={isMulti()}>
                        <View class="flex-row items-center gap-1.5">
                          <Input
                            class="h-7 flex-1 text-xs"
                            placeholder="One-line repo role (e.g. Backend API, Web UI)…"
                            value={noteDraft()}
                            disabled={scopeBusy()}
                            testID={`topic-overview-project-note-${binding().projectId}`}
                            onChange={({ value }) => noteDraft.set(value)}
                            onSubmit={() => {
                              if (noteDirty() && !scopeBusy()) {
                                void updateProjectBinding(
                                  binding().projectId,
                                  binding().isPrimary,
                                  noteDraft(),
                                );
                              }
                            }}
                          />
                          <If when={noteDirty()}>
                            <Button
                              variant="outline"
                              size="xs"
                              label="Save"
                              disabled={scopeBusy()}
                              testID={`topic-overview-save-note-${binding().projectId}`}
                              onPress={() =>
                                void updateProjectBinding(
                                  binding().projectId,
                                  binding().isPrimary,
                                  noteDraft(),
                                )
                              }
                            />
                          </If>
                        </View>
                      </If>
                    </View>
                  );
                }}
              </Each>
              <If when={unlinkedProjects().length > 0}>
                <View class="flex-row items-center gap-2 pt-1">
                  <CompactSelect
                    value={linkProjectId()}
                    onValueChange={({ value }) => linkProjectId.set(value ?? "")}
                    items={[
                      { value: "", title: "Select project to link..." },
                      ...unlinkedProjects().map((p) => ({ value: p.id, title: p.title })),
                    ]}
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    label="Link Project"
                    disabled={scopeBusy() || !linkProjectId()}
                    onPress={() => void linkProject()}
                  />
                </View>
              </If>
            </View>

            <Separator />

            <View class="flex flex-col gap-3">
              <View class="flex-row items-center justify-between">
                <View class="flex-1 flex-col gap-0.5 pr-3">
                  <Text class="text-xs font-medium text-foreground">Lead Mode</Text>
                  <Text class="text-[11px] text-muted-foreground">
                    {liveTopic().leadMode === "full"
                      ? "Full Coordinator: runs in the bound primary project with Lead runtime permissions and MCP orchestration."
                      : "Read-only Coordinator: runs in topic scratch with read-only gating and delegates edits to Workers."}
                  </Text>
                </View>
                <CompactSelect
                  value={liveTopic().leadMode}
                  disabled={scopeBusy()}
                  onValueChange={({ value }) => {
                    if (value === "read_only" || value === "full") {
                      void updateTopicSetting({ leadMode: value });
                    }
                  }}
                  items={[
                    { value: "read_only", title: formatLeadModeLabel("read_only") },
                    { value: "full", title: formatLeadModeLabel("full") },
                  ]}
                />
              </View>

              <View class="flex-row items-center justify-between">
                <View class="flex-1 flex-col gap-0.5 pr-3">
                  <Text class="text-xs font-medium text-foreground">Lead Enforcement</Text>
                  <Text class="text-[11px] text-muted-foreground">
                    {liveTopic().leadMode === "full"
                      ? "Only applies to Read-only Coordinator mode."
                      : `Current provider gating: ${enforcementBadge().label}`}
                  </Text>
                </View>
                <Switch
                  checked={liveTopic().strictEnforcement}
                  disabled={scopeBusy() || liveTopic().leadMode === "full"}
                  onCheckedChange={({ checked }) =>
                    void updateTopicSetting({ strictEnforcement: checked })
                  }
                />
              </View>

              <View class="flex-row items-center justify-between">
                <View class="flex-1 flex-col gap-0.5 pr-3">
                  <Text class="text-xs font-medium text-foreground">Worker Execution Ceiling</Text>
                  <Text class="text-[11px] text-muted-foreground">
                    {effectiveWorkerCeiling() !== liveTopic().workerRuntimeCeiling
                      ? `Configured: ${formatRuntimeCeilingLabel(liveTopic().workerRuntimeCeiling)} (capped by session ceiling: ${formatRuntimeCeilingLabel(sessionCeiling())}).`
                      : "Maximum runtime permission granted to delegated Workers."}
                  </Text>
                </View>
                <CompactSelect
                  value={effectiveWorkerCeiling()}
                  onValueChange={({ value }) => {
                    if (value) void updateTopicSetting({ workerRuntimeCeiling: value as RuntimeMode });
                  }}
                  items={allowedCeilings().map((mode) => ({
                    value: mode,
                    title: formatRuntimeCeilingLabel(mode),
                  }))}
                />
              </View>

              <View class="flex-row items-center justify-between">
                <View class="flex-1 flex-col gap-0.5 pr-3">
                  <Text class="text-xs font-medium text-foreground">Automation Paused</Text>
                  <Text class="text-[11px] text-muted-foreground">
                    Pause automatic wakeups while keeping manual Lead chat active.
                  </Text>
                </View>
                <Switch
                  checked={liveTopic().automationPaused}
                  disabled={scopeBusy()}
                  onCheckedChange={({ checked }) =>
                    void updateTopicSetting({ automationPaused: checked })
                  }
                />
              </View>

              <View class="flex-row items-center justify-between">
                <Text class="text-xs text-muted-foreground">{`Topic Revision: ${liveTopic().revision}`}</Text>
                <Text class="text-xs text-muted-foreground">
                  {`Lead Session Epoch: ${leadThreadDetail()?.thread.sessionEpoch ?? 1}`}
                </Text>
              </View>
            </View>
          </CardContent>
        </Card>
      </View>

      {/* Memory Create / Edit Dialog */}
      <Dialog
        open={memoryDialogOpen()}
        onOpenChange={({ open }) => {
          if (!open && !memBusy()) memoryDialogOpen.set(false);
        }}
      >
        <DialogContent class="max-w-lg p-6 gap-4">
          <DialogHeader>
            <DialogTitle text={editingEntry() ? "Edit Memory Entry" : "Add Memory Entry"} />
            <DialogDescription
              text={
                editingEntry()
                  ? `Updating revision ${editingEntry()!.revision} with optimistic lock.`
                  : "Create a durable Topic memory entry."
              }
            />
          </DialogHeader>
          <View class="flex flex-col gap-4">
            <If when={memError() !== null}>
              <UiErrorBanner message={memError()} />
            </If>
            <Field>
              <FieldLabel label="Slug" />
              <Input
                class="h-9 text-sm"
                disabled={editingEntry() !== null}
                placeholder="e.g. sqlite-only-storage"
                value={memSlug()}
                onChange={({ value }) => memSlug.set(value)}
              />
            </Field>
            <Field>
              <FieldLabel label="Kind" />
              <CompactSelect
                value={memKind()}
                onValueChange={({ value }) => {
                  if (value) memKind.set(value as TopicMemoryKind);
                }}
                items={MEMORY_KINDS.map((k) => ({
                  value: k,
                  title: formatMemoryKindLabel(k),
                }))}
              />
            </Field>
            <If when={memoryScopeItems().length > 1}>
              <Field>
                <FieldLabel label="Applies to" />
                <CompactSelect
                  value={memProjectId()}
                  onValueChange={({ value }) => memProjectId.set(value ?? "")}
                  items={memoryScopeItems()}
                />
              </Field>
            </If>
            <Field>
              <FieldLabel label="Content" />
              <Textarea
                class="min-h-28 text-sm"
                placeholder="Markdown content..."
                value={memContent()}
                onChange={({ value }) => memContent.set(value)}
              />
            </Field>
            <View class="flex-row items-center justify-between rounded-md border border-border px-3 py-2">
              <Text class="text-sm text-foreground">Lock entry (prevent Lead edits)</Text>
              <Switch
                checked={memLocked()}
                onCheckedChange={({ checked }) => memLocked.set(checked)}
              />
            </View>
          </View>
          <DialogFooter>
            <Button
              variant="outline"
              label="Cancel"
              disabled={memBusy()}
              onPress={() => memoryDialogOpen.set(false)}
            />
            <Button
              label={memBusy() ? "Saving..." : "Save"}
              disabled={memBusy()}
              onPress={() => void saveMemory()}
            />
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Memory History Dialog */}
      <Dialog
        open={historyEntry() !== null}
        onOpenChange={({ open }) => {
          if (!open) historyEntry.set(null);
        }}
      >
        <DialogContent class="max-w-xl p-6 gap-4">
          <DialogHeader>
            <DialogTitle text={`Revision History · ${historyEntry()?.slug ?? ""}`} />
            <DialogDescription text="Full revision audit trail for this memory entry." />
          </DialogHeader>
          <If when={historyError() !== null}>
            <UiErrorBanner message={historyError()} />
          </If>
          <Scroll class="flex-1" style={{ height: 340 }}>
            <View class="flex flex-col gap-2 pr-2">
              <If when={historyLoading()}>
                <Spinner class="size-4 text-muted-foreground" />
              </If>
              <If when={!historyLoading() && historyRecords().length === 0}>
                <Text class="text-xs text-muted-foreground">No history records found.</Text>
              </If>
              <Each of={historyRecords()} key={(rec) => rec.id}>
                {(rec) => (
                  <View class="flex flex-col gap-1 rounded-md border border-border p-3">
                    <View class="flex-row items-center justify-between">
                      <Text class="text-xs font-semibold text-foreground">
                        {`rev ${rec().revision} · ${rec().action} · by ${rec().author}`}
                      </Text>
                      <Text class="text-[11px] text-muted-foreground">
                        {`topic rev ${rec().topicRevision}`}
                      </Text>
                    </View>
                    <Text class="text-xs text-foreground">{rec().snapshot.content}</Text>
                  </View>
                )}
              </Each>
            </View>
          </Scroll>
          <DialogFooter>
            <Button variant="outline" label="Close" onPress={() => historyEntry.set(null)} />
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Scroll>
  );
}
