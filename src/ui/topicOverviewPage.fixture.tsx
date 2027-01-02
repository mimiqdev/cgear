import { host, mount, signal, Text, View } from "nsh";
import { Toaster } from "nsh-shadcn";

import type {
  CommandReceipt,
  DelegatedTaskRecord,
  EnvironmentId,
  ProjectId,
  ProjectShell,
  ProviderInstanceId,
  ThreadId,
  ThreadShell,
  TopicAskGrant,
  TopicDetail,
  TopicMemoryCandidate,
  TopicMemoryEntry,
  TopicShell,
  TopicUsageSummaryResponse,
} from "../contracts";
import { EnvironmentStore } from "../runtime/environmentStore";
import { ClientRegistry } from "../runtime/registry";
import { TopicOverviewPage } from "./TopicOverviewPage";
import { uiStorage } from "./nshPersistence";

const ENV_ID = "env-overview-page-test" as EnvironmentId;
const SCRATCH_PROJECT_ID = "proj-scratch" as ProjectId;
const PROJECT_A_ID = "proj-a" as ProjectId;
const PROJECT_B_ID = "proj-b" as ProjectId;
const LEAD_ID = "th-lead" as ThreadId;

const INITIAL_TOPIC: TopicShell = {
  id: "topic-design-system",
  slug: "design-system-overhaul",
  title: "Unify C-Gear Workspace Surfaces",
  briefMd:
    "# Workspace Goals\n\nKeep all workspace pages **flat** and hairline-separated.\n\n- Zero nested cards\n- Consistent `hairline` borders",
  briefRevision: 3,
  leadThreadId: LEAD_ID,
  leadMode: "read_only",
  strictEnforcement: true,
  workerRuntimeCeiling: "full-access",
  autoDreamEnabled: true,
  lastDreamRunOrdinal: 0,
  automationPaused: false,
  maxAutoTurnsPerHumanTurn: 15,
  status: "active",
  revision: 7,
  projects: [
    {
      topicId: "topic-design-system",
      projectId: PROJECT_A_ID,
      isPrimary: true,
      note: "Web UI",
      addedAt: "2026-12-26T10:00:00Z",
    },
    {
      topicId: "topic-design-system",
      projectId: PROJECT_B_ID,
      isPrimary: false,
      note: "Backend API",
      addedAt: "2026-12-26T10:00:00Z",
    },
  ],
  createdAt: "2026-12-26T10:00:00Z",
  updatedAt: "2026-12-26T10:00:00Z",
};

const PROJECTS: ProjectShell[] = [
  {
    id: SCRATCH_PROJECT_ID,
    title: "Topic Scratch",
    workspaceRoot: "/tmp/topic-scratch",
    defaultModelSelection: null,
    archivedAt: null,
    createdAt: "2026-12-26T10:00:00Z",
    updatedAt: "2026-12-26T10:00:00Z",
  },
  {
    id: PROJECT_A_ID,
    title: "cgear-web",
    workspaceRoot: "/repo/cgear-web",
    defaultModelSelection: null,
    archivedAt: null,
    createdAt: "2026-12-26T10:00:00Z",
    updatedAt: "2026-12-26T10:00:00Z",
  },
  {
    id: PROJECT_B_ID,
    title: "cgear-api",
    workspaceRoot: "/repo/cgear-api",
    defaultModelSelection: null,
    archivedAt: null,
    createdAt: "2026-12-26T10:00:00Z",
    updatedAt: "2026-12-26T10:00:00Z",
  },
];

const MEMORIES: TopicMemoryEntry[] = [
  {
    id: "mem-1",
    topicId: INITIAL_TOPIC.id,
    slug: "flat-hairline-layout",
    reviewAfter: "2000-01-01",
    summary: "Use hairline borders in the Overview",
    injectionScope: "always",
    kind: "decision",
    content:
      "Use **hairline borders** instead of nested cards across overview sections.\n\n- Keep spacing tight\n- Reuse `TimelineMarkdown`",
    status: "active",
    locked: true,
    author: "user",
    revision: 2,
    projectId: PROJECT_A_ID,
    sourceAnchors: [
      {
        threadId: LEAD_ID,
        messageId: "item-anchor-1",
        sentAt: "2026-12-26T10:04:00Z",
      },
    ],
    createdAt: "2026-12-26T10:00:00Z",
    updatedAt: "2026-12-26T10:05:00Z",
  },
  {
    id: "mem-3",
    topicId: INITIAL_TOPIC.id,
    slug: "api-theme-parity",
    summary: "Shared theme tokens",
    injectionScope: "on_demand",
    kind: "fact",
    content: "Both `Clean` and `C-Gear` themes share the same token set in `cgearTheme.ts`.",
    status: "active",
    locked: false,
    author: "lead",
    revision: 1,
    createdAt: "2026-12-26T10:02:00Z",
    updatedAt: "2026-12-26T10:03:00Z",
  },
  {
    id: "mem-4",
    topicId: INITIAL_TOPIC.id,
    slug: "memory-split-breakpoint",
    summary: "Check the breakpoint",
    injectionScope: "lead_only",
    kind: "open_question",
    content: "Confirm whether `860px` breakpoint feels comfortable on half-screen laptops.",
    status: "active",
    locked: false,
    author: "user",
    revision: 1,
    createdAt: "2026-12-26T10:01:00Z",
    updatedAt: "2026-12-26T10:02:00Z",
  },
  {
    id: "mem-2",
    topicId: INITIAL_TOPIC.id,
    slug: "legacy-card-grid",
    summary: "Boxed cards",
    injectionScope: "on_demand",
    kind: "constraint",
    content: "Superseded boxed card layout.",
    status: "superseded",
    locked: false,
    author: "lead",
    revision: 1,
    createdAt: "2026-12-25T10:00:00Z",
    updatedAt: "2026-12-26T09:00:00Z",
  },
];

const LEAD_THREAD: ThreadShell = {
  id: LEAD_ID,
  projectId: SCRATCH_PROJECT_ID,
  title: INITIAL_TOPIC.title,
  createdBy: "user",
  creationSource: "client",
  status: "idle",
  sessionEpoch: 2,
  activeRunId: null,
  latestRunId: null,
  activeProviderThreadId: null,
  pendingRequestCount: 0,
  itemCount: 0,
  lastError: null,
  latestMessagePreview: null,
  providerInstanceId: "codex",
  modelSelection: { instanceId: "codex", model: "gpt-5.4", options: [] },
  runtimeMode: "approval-required",
  interactionMode: "default",
  workspace: {
    mode: "shared",
    backend: "git-worktree",
    rootPath: "/repo/cgear",
    branch: "main",
  },
  lineage: {
    parentThreadId: null,
    relationshipToParent: null,
    rootThreadId: LEAD_ID,
  },
  createdAt: "2026-12-26T10:00:00Z",
  updatedAt: "2026-12-26T10:00:00Z",
  archivedAt: null,
};

const ACTIVE_WORKER_TASK: DelegatedTaskRecord = {
  taskId: "task-live-1",
  parentThreadId: LEAD_ID,
  parentRunId: "run-lead-1",
  childThreadId: "th-worker-live" as ThreadId,
  childRunId: "run-worker-1",
  title: "Verify theme parity on Overview",
  role: "review",
  modelSelection: { instanceId: "codex", model: "gpt-5.4", options: [] },
  runtimeMode: "full-access",
  interactionMode: "default",
  status: "running",
  workState: "working",
  hasPendingApproval: false,
  hasPendingQuestion: false,
  createdAt: "2026-12-26T10:10:00Z",
  updatedAt: "2026-12-26T10:11:00Z",
  completedAt: null,
};

const OTHER_TOPIC: TopicShell = {
  ...INITIAL_TOPIC,
  id: "topic-other",
  slug: "other-topic",
  title: "Other Failing Topic",
};

const FAILED_WORKER_A: DelegatedTaskRecord = {
  taskId: "task-failed-1",
  parentThreadId: LEAD_ID,
  parentRunId: "run-lead-2",
  childThreadId: "th-worker-failed-1" as ThreadId,
  childRunId: "run-worker-failed-1",
  title: "Build linux package",
  role: "implementation",
  modelSelection: { instanceId: "codex", model: "gpt-5.4", options: [] },
  runtimeMode: "full-access",
  interactionMode: "default",
  status: "failed",
  workState: "failed",
  hasPendingApproval: false,
  hasPendingQuestion: false,
  createdAt: "2026-12-26T10:12:00Z",
  updatedAt: "2026-12-26T10:13:00Z",
  completedAt: "2026-12-26T10:13:00Z",
};

const FAILED_WORKER_B: DelegatedTaskRecord = {
  ...FAILED_WORKER_A,
  taskId: "task-failed-2",
  childThreadId: "th-worker-failed-2" as ThreadId,
  childRunId: "run-worker-failed-2",
  title: "Run integration smoke check",
  updatedAt: "2026-12-26T10:14:00Z",
  completedAt: "2026-12-26T10:14:00Z",
};

const RESULT_CARD_TASK: DelegatedTaskRecord = {
  taskId: "task-result-1",
  parentThreadId: LEAD_ID,
  parentRunId: "run-lead-3",
  childThreadId: "th-worker-result-1" as ThreadId,
  childRunId: "run-worker-result-1",
  title: "Audit theme tokens",
  role: "review",
  modelSelection: { instanceId: "codex", model: "gpt-5.4", options: [] },
  runtimeMode: "full-access",
  interactionMode: "default",
  status: "completed",
  workState: "completed",
  summary: "Verified all theme tokens across light and dark palettes.",
  hasPendingApproval: false,
  hasPendingQuestion: false,
  acceptance: {
    policy: {
      acceptor: "user",
      requiredArtifacts: ["src/ui/cgearTheme.ts"],
      criteria: ["Keep zero border-l accent bars"],
    },
    state: "pending",
    evidence: {
      childRunId: "run-worker-result-1",
      revision: "1234567890abcdef",
      submitted: true,
      artifacts: [{ reference: "src/ui/cgearTheme.ts", required: true, present: true }],
      checks: [{ name: "check-repo", exitCode: 0 }],
      unverified: ["macOS native titlebar"],
      missing: [],
      recordedAt: "2026-12-26T10:15:00Z",
    },
  },
  createdAt: "2026-12-26T10:14:00Z",
  updatedAt: "2026-12-26T10:15:00Z",
  completedAt: "2026-12-26T10:15:00Z",
};

export default function TopicOverviewPageFixture() {
  uiStorage.removeItem("cgear.ui.dismissedTopicAlerts.topic-design-system");
  const events = signal<string[]>([]);
  const record = (ev: string) => events.update((prev) => [...prev, ev]);
  const activeTopic = signal<TopicShell>(INITIAL_TOPIC);
  const constrainWidth = signal(false);
  let failNextUsage = false;
  let hasActiveWorker = false;
  let hasFailedWorkers = false;
  let hasResultCard = false;
  let leadWaiting = false;
  let fixtureMemories: TopicMemoryEntry[] = [...MEMORIES];
  let promotionIds: string[] = [];
  let fixtureCandidates: TopicMemoryCandidate[] = [];

  const store = new EnvironmentStore(ENV_ID);
  store.projects.set(PROJECTS);
  store.topics.set([INITIAL_TOPIC]);
  store.providers.set([]);
  store.peerLinks.set([]);
  store.pendingAttention.set([]);
  store.threads.set([LEAD_THREAD]);

  const syncThreads = () => {
    const lead: ThreadShell = {
      ...LEAD_THREAD,
      status: leadWaiting ? "waiting_approval" : "idle",
      pendingRequestCount: leadWaiting ? 1 : 0,
    };
    const delegatedTasks: DelegatedTaskRecord[] = [
      ...(hasActiveWorker ? [ACTIVE_WORKER_TASK] : []),
      ...(hasFailedWorkers ? [FAILED_WORKER_A, FAILED_WORKER_B] : []),
      ...(hasResultCard ? [RESULT_CARD_TASK] : []),
    ];
    store.threadDetails.set(LEAD_ID, {
      thread: lead,
      items: [],
      itemsHasOlder: false,
      runs: [],
      pendingApprovals: [],
      pendingQuestions: [],
      pendingSecretRequests: [],
      delegatedTasks,
      checkpoints: [],
      queuedMessages: [],
      workspaceNotes: [],
      latestReviewSummary: null,
    } as never);
    store.setThreadDetail(LEAD_ID, store.threadDetails.get(LEAD_ID) ?? null);
    // Force reactive bump on threads list so computed dependencies re-read threadDetails.
    store.threads.set([
      lead,
      ...(hasActiveWorker
        ? [
            {
              ...LEAD_THREAD,
              id: ACTIVE_WORKER_TASK.childThreadId,
              projectId: PROJECT_A_ID,
              title: ACTIVE_WORKER_TASK.title,
              status: "running" as const,
              lineage: {
                parentThreadId: LEAD_ID,
                relationshipToParent: "subagent" as const,
                rootThreadId: LEAD_ID,
              },
            },
          ]
        : []),
    ]);
  };
  const setActiveWorker = (enabled: boolean) => {
    hasActiveWorker = enabled;
    syncThreads();
  };
  setActiveWorker(false);

  const registry = new ClientRegistry();
  const savedEnv = {
    environmentId: ENV_ID,
    displayName: "Test Host",
    host: "127.0.0.1",
    port: 7319,
    scheme: "http" as const,
    sessionId: "sess-1",
    maxRuntimeMode: "full-access" as const,
    scopes: ["orchestration:read", "orchestration:operate"],
    expiresAt: "2027-01-01T00:00:00Z",
    lastConnectedAt: null,
  };
  const regAny = registry as unknown as {
    connections: Map<EnvironmentId, { store: EnvironmentStore; saved: typeof savedEnv }>;
    environments: { set: (v: unknown[]) => void };
    activeEnvironmentId: { set: (v: EnvironmentId | null) => void };
    activeProjectId: { set: (v: ProjectId | null) => void };
    activeThreadId: { set: (v: ThreadId | null) => void };
  };
  regAny.environments.set([savedEnv]);
  regAny.connections.set(ENV_ID, { store, saved: savedEnv });
  regAny.activeEnvironmentId.set(ENV_ID);
  regAny.activeProjectId.set(SCRATCH_PROJECT_ID);
  regAny.activeThreadId.set(LEAD_ID);

  if (host.params.cached) {
    store.setTopicDetail({ topic: INITIAL_TOPIC, memoryEntries: MEMORIES.slice(0, 1) });
    store.reconcileTopics([{ ...INITIAL_TOPIC, revision: INITIAL_TOPIC.revision + 1 }]);
  }
  const deferRequest = (name: string) => {
    record(name);
    return new Promise<void>((resolve) => host.on(name, () => resolve()));
  };
  registry.fetchTopicDetail = async (): Promise<TopicDetail> => {
    if (host.params.deferRequests) await deferRequest("detail");
    return {
      topic: store.topics()[0] ?? INITIAL_TOPIC,
      memoryEntries: fixtureMemories,
      memoryPromotionIds: promotionIds,
      memoryInjectionCounts: { "mem-1": 7 },
      memoryCandidates: fixtureCandidates,
    };
  };

  let fixtureGrants: TopicAskGrant[] = [
    {
      id: "tqag_fixture_1",
      sourceTopicId: INITIAL_TOPIC.id,
      targetTopicId: "topic-other",
      scope: "always",
      createdAt: "2026-12-29T00:00:00Z",
    },
  ];
  registry.listTopicAskGrants = async () => {
    if (host.params.deferRequests) await deferRequest("grants");
    return [...fixtureGrants];
  };
  registry.createTopicAskGrant = async (_env, sourceTopicId, targetTopicId, scope) => {
    record(`grant:create:${targetTopicId}:${scope}`);
    const g = {
      id: `tqag_${Date.now()}`,
      sourceTopicId,
      targetTopicId,
      scope,
      createdAt: "2026-12-29T00:00:00Z",
    };
    fixtureGrants = [...fixtureGrants, g];
    return g;
  };
  registry.revokeTopicAskGrant = async (_env, _sourceTopicId, grantId) => {
    record(`grant:revoke:${grantId}`);
    fixtureGrants = fixtureGrants.map((g) =>
      g.id === grantId ? { ...g, revokedAt: "2026-12-29T00:01:00Z" } : g,
    );
    return fixtureGrants.find((g) => g.id === grantId)!;
  };

  registry.fetchTopicUsageSummary = async (
    _envId,
    topicId,
    query,
  ): Promise<TopicUsageSummaryResponse> => {
    if (host.params.deferRequests) record("usage");
    if (failNextUsage) {
      failNextUsage = false;
      throw new Error("Manual refresh failed");
    }
    if (topicId === OTHER_TOPIC.id) {
      throw new Error("Topic usage unavailable");
    }
    if (query?.days === 90) {
      throw new Error("90d usage failed");
    }
    if (query?.days === undefined) {
      return {
        topicId,
        includesArchivedWorkers: false,
        workerCount: 0,
        archivedWorkerCount: 0,
        remoteDelegationCount: 0,
        totals: { inputTokens: 80, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 100, runCount: 1, threadCount: 1 },
        lead: { inputTokens: 80, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 100, runCount: 1, threadCount: 1 },
        workers: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, runCount: 0, threadCount: 0 },
        human: { inputTokens: 80, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 100, runCount: 1, threadCount: 1 },
        auto: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, runCount: 0, threadCount: 0 },
        leadAuto: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, runCount: 0, threadCount: 0 },
        unknownRuns: { total: 1, lead: 1, workers: 0, human: 0, auto: 1, leadAuto: 1 },
        byModel: [],
      };
    }
    const isWeek = query?.days === 7;
    return {
      topicId,
      ...(query?.days !== undefined ? { days: query.days } : {}),
      includesArchivedWorkers: false,
      workerCount: 2,
      archivedWorkerCount: 1,
      remoteDelegationCount: isWeek ? 0 : 1,
      totals: {
        inputTokens: isWeek ? 1_200 : 10_000,
        outputTokens: isWeek ? 300 : 2_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: isWeek ? 1_500 : 12_000,
        runCount: isWeek ? 2 : 6,
        threadCount: isWeek ? 2 : 3,
      },
      lead: {
        inputTokens: isWeek ? 400 : 3_000,
        outputTokens: isWeek ? 100 : 1_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: isWeek ? 500 : 4_000,
        runCount: isWeek ? 1 : 2,
        threadCount: 1,
      },
      workers: {
        inputTokens: isWeek ? 800 : 7_000,
        outputTokens: isWeek ? 200 : 1_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: isWeek ? 1_000 : 8_000,
        runCount: isWeek ? 1 : 4,
        threadCount: isWeek ? 1 : 2,
      },
      human: {
        inputTokens: isWeek ? 400 : 2_000,
        outputTokens: isWeek ? 100 : 500,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: isWeek ? 500 : 2_500,
        runCount: 1,
        threadCount: 1,
      },
      auto: {
        inputTokens: isWeek ? 800 : 8_000,
        outputTokens: isWeek ? 200 : 1_500,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: isWeek ? 1_000 : 9_500,
        runCount: isWeek ? 1 : 5,
        threadCount: isWeek ? 1 : 3,
      },
      leadAuto: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: isWeek ? 0 : 1_500,
        runCount: isWeek ? 0 : 1,
        threadCount: isWeek ? 0 : 1,
      },
      unknownRuns: {
        total: isWeek ? 0 : 2,
        lead: isWeek ? 0 : 1,
        workers: isWeek ? 0 : 1,
        human: 0,
        auto: isWeek ? 0 : 2,
        leadAuto: isWeek ? 0 : 1,
      },
      byModel: [
        {
          providerInstanceId: "codex" as ProviderInstanceId,
          modelId: "gpt-5.4",
          totals: {
            inputTokens: isWeek ? 800 : 7_000,
            outputTokens: isWeek ? 200 : 1_000,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalTokens: isWeek ? 1_000 : 8_000,
            runCount: isWeek ? 1 : 4,
            threadCount: isWeek ? 1 : 2,
          },
        },
        {
          providerInstanceId: "claude" as ProviderInstanceId,
          modelId: "claude-sonnet-4-6",
          totals: {
            inputTokens: isWeek ? 400 : 3_000,
            outputTokens: isWeek ? 100 : 1_000,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalTokens: isWeek ? 500 : 4_000,
            runCount: isWeek ? 1 : 2,
            threadCount: 1,
          },
        },
      ],
    };
  };

  registry.dispatchCommand = async (_envId, cmd): Promise<CommandReceipt> => {
    record(`cmd:${cmd.type}`);
    const current = store.topics()[0] ?? INITIAL_TOPIC;
    if (cmd.type === "topicBriefUpdate") {
      store.topics.set([
        {
          ...current,
          briefMd: cmd.briefMd,
          briefRevision: current.briefRevision + 1,
          revision: current.revision + 1,
        },
      ]);
    } else if (cmd.type === "topicDreamNow") {
      store.topics.set([{ ...current, revision: current.revision + 1, dreamState: "running" }]);
      host.on("finishDream", () => {
        promotionIds = ["mem-3"];
        fixtureMemories = fixtureMemories.map((m) => m.id === "mem-3" ? { ...m, kind: "constraint" } : m);
        store.topics.set([{ ...current, revision: current.revision + 2, lastDreamAt: new Date().toISOString() }]);
      });
    } else if (cmd.type === "topicMemoryPromotionReview") {
      record(cmd.accept ? "accepted" : "dismissed");
      promotionIds = [];
      store.topics.set([{ ...current, revision: current.revision + 1 }]);
    } else if (cmd.type === "topicUpdate") {
      if (cmd.autoDreamEnabled !== undefined) record(`automatic-${cmd.autoDreamEnabled}`);
      store.topics.set([
        {
          ...current,
          ...(cmd.leadMode !== undefined ? { leadMode: cmd.leadMode } : {}),
          ...(cmd.strictEnforcement !== undefined
            ? { strictEnforcement: cmd.strictEnforcement }
            : {}),
          ...(cmd.workerRuntimeCeiling !== undefined
            ? { workerRuntimeCeiling: cmd.workerRuntimeCeiling }
            : {}),
          autoDreamEnabled: cmd.autoDreamEnabled ?? current.autoDreamEnabled,
          ...(cmd.automationPaused !== undefined
            ? { automationPaused: cmd.automationPaused }
            : {}),
          ...(cmd.maxAutoTurnsPerHumanTurn !== undefined
            ? { maxAutoTurnsPerHumanTurn: cmd.maxAutoTurnsPerHumanTurn }
            : {}),
          ...(cmd.status !== undefined
            ? {
                status: cmd.status,
                archivedAt: cmd.status === "archived" ? "2026-12-27T00:00:00Z" : undefined,
              }
            : {}),
          revision: current.revision + 1,
        },
      ]);
    } else if (cmd.type === "topicArchive") {
      store.topics.set([
        {
          ...current,
          status: "archived",
          archivedAt: "2026-12-27T00:00:00Z",
          revision: current.revision + 1,
        },
      ]);
    } else if (cmd.type === "topicMemoryUpsert") {
      const existing = fixtureMemories.find((m) => m.slug === cmd.slug);
      if (existing) {
        fixtureMemories = fixtureMemories.map((m) =>
          m.slug === cmd.slug
            ? {
                ...m,
                kind: cmd.kind,
                summary: cmd.summary || cmd.content,
                injectionScope: cmd.injectionScope ?? m.injectionScope,
                content: cmd.content,
                locked: cmd.locked ?? m.locked,
                revision: m.revision + 1,
                updatedAt: "2026-12-28T00:00:00Z",
              }
            : m,
        );
      } else {
        fixtureMemories = [
          {
            id: `mem-${fixtureMemories.length + 10}`,
            topicId: cmd.topicId,
            slug: cmd.slug,
            kind: cmd.kind,
            summary: cmd.summary || cmd.content,
            injectionScope: cmd.injectionScope ?? "on_demand",
            content: cmd.content,
            status: "active",
            locked: cmd.locked ?? false,
            author: cmd.author,
            revision: 1,
            createdAt: "2026-12-28T00:00:00Z",
            updatedAt: "2026-12-28T00:00:00Z",
          },
          ...fixtureMemories,
        ];
      }
      store.topics.set([{ ...current, revision: current.revision + 1 }]);
    } else if (cmd.type === "topicLeadRolloverSession") {
      record(`rollover:${cmd.modelSelection?.model ?? "none"}`);
    }
    return {
      commandId: cmd.commandId ?? "cmd-test",
      aggregateKind: "topic",
      aggregateId: INITIAL_TOPIC.id,
      commandType: cmd.type,
      status: "accepted",
      acceptedAt: "2026-12-27T00:00:00Z",
      resultSequence: 1,
    };
  };

  return (
    <View class="h-full w-full flex-col bg-background">
      <View class="shrink-0 flex-row flex-wrap items-center gap-2 border-b border-border/40 px-2 py-1">
        <Text testID="overview-page-events" class="text-[10px]">
          {() => events().join(",") || "NONE"}
        </Text>
        <View
          role="button"
          focusable
          testID="fixture-toggle-archive"
          onPress={() => {
            const cur = store.topics()[0]!;
            const nextArchived = cur.status !== "archived";
            store.topics.set([
              {
                ...cur,
                status: nextArchived ? "archived" : "active",
                archivedAt: nextArchived ? "2026-12-27T00:00:00Z" : undefined,
                revision: cur.revision + 1,
              },
            ]);
          }}
        >
          <Text class="text-[10px]">Toggle Archive</Text>
        </View>
        <View
          role="button"
          focusable
          testID="fixture-bump-remote-brief"
          onPress={() => {
            const cur = store.topics()[0]!;
            store.topics.set([
              {
                ...cur,
                briefMd: "Remote update from Lead Coordinator.",
                briefRevision: cur.briefRevision + 1,
                revision: cur.revision + 1,
              },
            ]);
          }}
        >
          <Text class="text-[10px]">Bump Remote Brief</Text>
        </View>
        <View
          role="button"
          focusable
          testID="fixture-toggle-cgear"
          onPress={() => {
            registry.themeStyle.set(registry.themeStyle() === "cgear" ? "clean" : "cgear");
          }}
        >
          <Text class="text-[10px]">Toggle Theme</Text>
        </View>
        <View
          role="button"
          focusable
          testID="fixture-fail-next-usage"
          onPress={() => {
            failNextUsage = true;
          }}
        >
          <Text class="text-[10px]">Fail Next Usage</Text>
        </View>
        <View
          role="button"
          focusable
          testID="fixture-switch-topic"
          onPress={() => {
            const next = activeTopic().id === INITIAL_TOPIC.id ? OTHER_TOPIC : INITIAL_TOPIC;
            activeTopic.set(next);
            store.topics.set([next]);
          }}
        >
          <Text class="text-[10px]">Switch Topic</Text>
        </View>
        <View
          role="button"
          focusable
          testID="fixture-toggle-active-worker"
          onPress={() => {
            setActiveWorker(!hasActiveWorker);
          }}
        >
          <Text class="text-[10px]">Toggle Active Worker</Text>
        </View>
        <View
          role="button"
          focusable
          testID="fixture-toggle-failed-workers"
          onPress={() => {
            hasFailedWorkers = !hasFailedWorkers;
            syncThreads();
          }}
        >
          <Text class="text-[10px]">Toggle Failed Workers</Text>
        </View>
        <View
          role="button"
          focusable
          testID="fixture-toggle-result-card"
          onPress={() => {
            hasResultCard = !hasResultCard;
            syncThreads();
          }}
        >
          <Text class="text-[10px]">Toggle Result Card</Text>
        </View>
        <View
          role="button"
          focusable
          testID="fixture-toggle-lead-waiting"
          onPress={() => {
            leadWaiting = !leadWaiting;
            syncThreads();
          }}
        >
          <Text class="text-[10px]">Toggle Lead Waiting</Text>
        </View>
        <View
          role="button"
          focusable
          testID="fixture-toggle-constrain-width"
          onPress={() => constrainWidth.set(!constrainWidth())}
        >
          <Text class="text-[10px]">Toggle 458px</Text>
        </View>
        <View
          role="button"
          focusable
          testID="fixture-set-default-model"
          onPress={() => {
            const cur = store.topics()[0]!;
            store.topics.set([
              {
                ...cur,
                defaultModelSelection: {
                  instanceId: "codex" as ProviderInstanceId,
                  model: "gpt-6.3-astra",
                  options: [],
                },
                revision: cur.revision + 1,
              },
            ]);
          }}
        >
          <Text class="text-[10px]">Set Default Model</Text>
        </View>
        <View
          role="button"
          focusable
          testID="fixture-toggle-long-candidates"
          onPress={() => {
            if (fixtureCandidates.length > 0) {
              fixtureCandidates = [];
            } else {
              const longLines = Array.from({ length: 100 }, (_, i) => `Rule line ${i + 1}: keep layout flat.`).join("\n");
              fixtureCandidates = [
                {
                  candidateId: "tmemc-long",
                  topicId: INITIAL_TOPIC.id,
                  sourceThreadId: LEAD_ID,
                  sourceMessageId: "item-cand-1",
                  slug: "flat-hairline-layout",
                  kind: "decision",
                  summary: "Layout rules",
                  injectionScope: "always",
                  content: longLines,
                  projectId: PROJECT_A_ID,
                  existingEntryId: "mem-1",
                  expectedRevision: 2,
                  existingContent: MEMORIES[0]!.content,
                  existingKind: "decision",
                  existingLocked: true,
                  status: "pending",
                  createdAt: "2026-12-31T09:00:00Z",
                  updatedAt: "2026-12-31T09:00:00Z",
                },
                {
                  candidateId: "tmemc-second",
                  topicId: INITIAL_TOPIC.id,
                  sourceThreadId: LEAD_ID,
                  sourceMessageId: "item-cand-2",
                  slug: "second-candidate-rule",
                  kind: "fact",
                  summary: "Scroll bounds",
                  injectionScope: "on_demand",
                  content: "Second pending candidate for scroll bounds verification.",
                  status: "pending",
                  createdAt: "2026-12-31T09:01:00Z",
                  updatedAt: "2026-12-31T09:01:00Z",
                },
              ];
            }
            const cur = store.topics()[0]!;
            store.topics.set([{ ...cur, revision: cur.revision + 1 }]);
          }}
        >
          <Text class="text-[10px]">Toggle Long Candidates</Text>
        </View>
        <View
          role="button"
          focusable
          testID="fixture-toggle-paused-attention"
          onPress={() => {
            const cur = store.topics()[0]!;
            const nextPaused = !cur.automationPaused;
            store.topics.set([
              {
                ...cur,
                automationPaused: nextPaused,
                revision: cur.revision + 1,
              },
            ]);
            store.pendingAttention.set(
              nextPaused
                ? [
                    {
                      requestId: `topic-paused:${cur.id}`,
                      threadId: LEAD_ID,
                      topicId: cur.id,
                      requestKind: "automation_paused",
                      title: "Automation paused",
                      summary: "Automatic wakeups are paused.",
                      pauseReason: "manual",
                      createdAt: "2026-12-27T00:00:00Z",
                    },
                  ]
                : [],
            );
          }}
        >
          <Text class="text-[10px]">Toggle Paused Attention</Text>
        </View>
      </View>
      <View class="flex-1 min-h-0" style={constrainWidth() ? { width: 458 } : undefined}>
        <TopicOverviewPage
          registry={registry}
          environmentId={ENV_ID}
          topic={activeTopic()}
          onBackToChat={() => record("back")}
          onOpenWorkerThread={(tid) => record(`worker:${tid}`)}
          onOpenLeadMessage={(itemId) => record(`lead-msg:${itemId}`)}
        />
      </View>
      <Toaster />
    </View>
  );
}

mount(TopicOverviewPageFixture);
