import { host, mount, signal, Text, View } from "nsh";
import { Toaster } from "nsh-shadcn";

import type {
  CandidateGroup,
  DelegatedTaskRecord,
  EnvironmentId,
  ProjectId,
  ProjectShell,
  ThreadId,
  ThreadShell,
  TopicDetail,
  TopicShell,
} from "../contracts";
import { EnvironmentStore } from "../runtime/environmentStore";
import { ClientRegistry } from "../runtime/registry";
import { TopicOverviewPage } from "./TopicOverviewPage";

const ENV_ID = "env-overview-test" as EnvironmentId;
const SCRATCH_PROJECT_ID = "proj-scratch" as ProjectId;
const PROJECT_A_ID = "proj-a" as ProjectId;
const PROJECT_B_ID = "proj-b" as ProjectId;
const LEAD_ID = "th-lead" as ThreadId;

export const LONG_TITLE =
  "Overhaul Topic Overview Workers Execution Graph And Flat List Layout To Prevent Overflow Across Extremely Long Delegated Task Titles In Both Single Column And Parallel Fork Modes";

const TOPIC: TopicShell = {
  id: "topic-workers-ui",
  slug: "workers-graph-redesign",
  title: LONG_TITLE,
  briefMd: "Keep the execution graph readable.",
  briefRevision: 1,
  leadThreadId: LEAD_ID,
  leadMode: "read_only",
  strictEnforcement: true,
  workerRuntimeCeiling: "full-access",
  autoDreamEnabled: true,
  lastDreamRunOrdinal: 0,
  automationPaused: false,
  maxAutoTurnsPerHumanTurn: 15,
  status: "active",
  revision: 1,
  projects: [
    {
      topicId: "topic-workers-ui",
      projectId: PROJECT_A_ID,
      isPrimary: true,
      note: "Web UI",
      addedAt: "2026-12-26T10:00:00Z",
    },
    {
      topicId: "topic-workers-ui",
      projectId: PROJECT_B_ID,
      isPrimary: false,
      note: "API",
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

function makeThread(id: ThreadId, projectId: ProjectId, title: string): ThreadShell {
  return {
    id,
    projectId,
    title,
    createdBy: "user",
    creationSource: "client",
    status: id === LEAD_ID ? "running" : "idle",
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
      parentThreadId: id === LEAD_ID ? null : LEAD_ID,
      relationshipToParent: id === LEAD_ID ? null : "subagent",
      rootThreadId: LEAD_ID,
    },
    createdAt: "2026-12-26T10:00:00Z",
    updatedAt: "2026-12-26T10:00:00Z",
    archivedAt: null,
  };
}

function makeTask(
  taskId: string,
  childThreadId: ThreadId,
  parentRunId: string,
  createdAt: string,
  overrides: Partial<DelegatedTaskRecord> = {},
): DelegatedTaskRecord {
  return {
    taskId,
    parentThreadId: LEAD_ID,
    parentRunId,
    childThreadId,
    childRunId: `run_${taskId}`,
    title: `Task ${taskId}`,
    role: "worker",
    modelSelection: { instanceId: "codex", model: "gpt-5.4", options: [] },
    runtimeMode: "full-access",
    interactionMode: "default",
    workState: "completed",
    status: "completed",
    hasPendingApproval: false,
    hasPendingQuestion: false,
    createdAt,
    updatedAt: createdAt,
    completedAt: createdAt,
    ...overrides,
  };
}

const TASKS: DelegatedTaskRecord[] = [
  makeTask("seq1", "th-w-seq1" as ThreadId, "run_1", "2026-12-26T10:00:00Z", {
    title: LONG_TITLE,
    role: "worker",
    status: "completed",
  }),
  makeTask("par1", "th-w-par1" as ThreadId, "run_2", "2026-12-26T10:01:00Z", {
    title: LONG_TITLE,
    role: "implementation",
    status: "running",
    workState: "working",
    completedAt: null,
  }),
  makeTask("par2", "th-w-par2" as ThreadId, "run_2", "2026-12-26T10:01:01Z", {
    title: "Await approval for schema migration",
    role: "review",
    status: "completed",
    hasPendingApproval: true,
  }),
  makeTask("c1", "th-w-c1" as ThreadId, "run_2b", "2026-12-26T10:01:30Z", {
    title: "Column worker one with a longer descriptive title",
    role: "implementation",
    status: "completed",
  }),
  makeTask("c2", "th-w-c2" as ThreadId, "run_2b", "2026-12-26T10:01:31Z", {
    title: "Column worker two",
    role: "research",
    status: "completed",
  }),
  makeTask("c3", "th-w-c3" as ThreadId, "run_2b", "2026-12-26T10:01:32Z", {
    title: "Column worker three",
    role: "review",
    status: "completed",
  }),
  makeTask("r1", "th-w-r1" as ThreadId, "run_3", "2026-12-26T10:02:00Z", {
    title: "Rail worker one",
    status: "completed",
  }),
  makeTask("r2", "th-w-r2" as ThreadId, "run_3", "2026-12-26T10:02:01Z", {
    title: "Rail worker two",
    status: "failed",
    workState: "failed",
  }),
  makeTask("r3", "th-w-r3" as ThreadId, "run_3", "2026-12-26T10:02:02Z", {
    title: "Rail worker three",
    status: "completed",
  }),
  makeTask("r4", "th-w-r4" as ThreadId, "run_3", "2026-12-26T10:02:03Z", {
    title: "Rail worker four",
    status: "completed",
  }),
];

export default function TopicOverviewWorkersFixture() {
  const events = signal<string[]>([]);
  const record = (ev: string) => events.update((prev) => [...prev, ev]);

  const store = new EnvironmentStore(ENV_ID);
  store.projects.set(PROJECTS);
  store.topics.set([TOPIC]);
  store.providers.set([]);
  store.peerLinks.set([]);
  store.pendingAttention.set([]);
  store.threads.set([
    makeThread(LEAD_ID, SCRATCH_PROJECT_ID, TOPIC.title),
    makeThread("th-w-seq1" as ThreadId, PROJECT_A_ID, LONG_TITLE),
    makeThread("th-w-par1" as ThreadId, PROJECT_A_ID, LONG_TITLE),
    makeThread("th-w-par2" as ThreadId, PROJECT_B_ID, "Await approval for schema migration"),
    makeThread("th-w-c1" as ThreadId, PROJECT_A_ID, "Column worker one with a longer descriptive title"),
    makeThread("th-w-c2" as ThreadId, PROJECT_B_ID, "Column worker two"),
    makeThread("th-w-c3" as ThreadId, PROJECT_A_ID, "Column worker three"),
    makeThread("th-w-r1" as ThreadId, PROJECT_A_ID, "Rail worker one"),
    makeThread("th-w-r2" as ThreadId, PROJECT_B_ID, "Rail worker two"),
    makeThread("th-w-r3" as ThreadId, PROJECT_A_ID, "Rail worker three"),
    makeThread("th-w-r4" as ThreadId, PROJECT_B_ID, "Rail worker four"),
  ]);
  store.threadDetails.set(LEAD_ID, {
    thread: store.threads()[0]!,
    items: [],
    itemsHasOlder: false,
    runs: [],
    pendingApprovals: [],
    pendingQuestions: [],
    pendingSecretRequests: [],
    delegatedTasks: TASKS,
    checkpoints: [],
    queuedMessages: [],
    workspaceNotes: [],
    latestReviewSummary: null,
  } as never);

  const registry = new ClientRegistry();
  const regAny = registry as unknown as {
    connections: Map<EnvironmentId, { store: EnvironmentStore }>;
    environments: { set: (v: unknown[]) => void };
    activeEnvironmentId: { set: (v: EnvironmentId | null) => void };
    activeProjectId: { set: (v: ProjectId | null) => void };
    activeThreadId: { set: (v: ThreadId | null) => void };
  };
  regAny.environments.set([
    {
      environmentId: ENV_ID,
      displayName: "Test Host",
      host: "127.0.0.1",
      port: 7319,
      scheme: "http",
      sessionId: "sess-1",
      maxRuntimeMode: "full-access",
      scopes: ["orchestration:read", "orchestration:operate"],
      expiresAt: "2027-01-01T00:00:00Z",
      lastConnectedAt: null,
    },
  ]);
  regAny.connections.set(ENV_ID, { store });
  regAny.activeEnvironmentId.set(ENV_ID);
  regAny.activeProjectId.set(SCRATCH_PROJECT_ID);
  regAny.activeThreadId.set(LEAD_ID);

  const arena: CandidateGroup = {
    groupId: "race",
    topicId: TOPIC.id,
    createdAt: TOPIC.createdAt,
    promotionPolicy: "manual",
    baseLayerfsCommitId: "base123",
    status: "ready",
    verifyCommand: "test -e pass",
    winnerTaskId: null,
    workspaceSnapshot: null,
    entries: TASKS.slice(0, 2).map((task, i) => ({
      taskId: task.taskId,
      threadId: task.childThreadId,
      modelSelection: { ...task.modelSelection, model: i === 0 ? "Alpha" : "Beta" },
      title: i === 0 ? "Small patch" : "Refactor",
      role: null,
      summary: i === 0 ? "Keeps dependencies stable" : "Replaces the parser",
      status: "completed",
      workspaceSnapshot: { layerfsCommitId: `commit${i}`, workspaceHandle: `host:${i}` },
      verifyResult: { exitCode: i, passed: i === 0, output: "test output" },
      diffStats: { filesChanged: 2, insertions: 23, deletions: 4 },
      eliminated: false,
    })),
  };
  const topicDetail: TopicDetail = {
    topic: TOPIC,
    memoryEntries: [],
    candidateGroups: [arena],
  };
  registry.promoteCandidate = async (envId, groupId, winnerTaskId) => {
    record(`promote:${envId}:${groupId}:${winnerTaskId}`);
    const promoted: CandidateGroup = {
      ...arena,
      status: "promoted",
      winnerTaskId,
      workspaceSnapshot: arena.entries.find((e) => e.taskId === winnerTaskId)!.workspaceSnapshot,
      entries: arena.entries.map((e) => ({ ...e, eliminated: e.taskId !== winnerTaskId })),
    };
    topicDetail.candidateGroups = [promoted];
    return promoted;
  };
  registry.fetchTopicDetail = async () => topicDetail;
  registry.fetchTopicUsageSummary = async (_envId, topicId, query) => ({
    topicId,
    ...(query?.days !== undefined ? { days: query.days } : {}),
    includesArchivedWorkers: false,
    workerCount: 0,
    archivedWorkerCount: 0,
    remoteDelegationCount: 0,
    totals: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
      runCount: 0,
      threadCount: 0,
    },
    lead: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
      runCount: 0,
      threadCount: 0,
    },
    workers: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
      runCount: 0,
      threadCount: 0,
    },
    human: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
      runCount: 0,
      threadCount: 0,
    },
    auto: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
      runCount: 0,
      threadCount: 0,
    },
    leadAuto: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
      runCount: 0,
      threadCount: 0,
    },
    unknownRuns: { total: 0, lead: 0, workers: 0, human: 0, auto: 0, leadAuto: 0 },
    byModel: [],
  });

  if (host.params.discoverArena) {
    const threads = store.threads();
    store.threads.set(threads.filter((t) => !arena.entries.some((e) => e.threadId === t.id)));
    let delegated = false;
    host.on("delegate", () => {
      delegated = true;
      store.threads.set(threads);
    });
    registry.fetchTopicDetail = async () => {
      record("detail");
      return delegated ? topicDetail : { ...topicDetail, candidateGroups: [] };
    };
    registry.listTopicAskGrants = async () => {
      record("grants");
      return [];
    };
    const fetchUsage = registry.fetchTopicUsageSummary;
    registry.fetchTopicUsageSummary = (...args) => {
      record("usage");
      return fetchUsage(...args);
    };
  }

  return (
    <View class="h-full w-full flex-col bg-background">
      <Text testID="overview-events" class="text-[10px]">
        {() => events().join(",") || "NONE"}
      </Text>
      <View class="flex-1 min-h-0">
        <TopicOverviewPage
          registry={registry}
          environmentId={ENV_ID}
          topic={TOPIC}
          onBackToChat={() => record("lead")}
          onOpenWorkerThread={(tid) => record(`worker:${tid}`)}
        />
      </View>
      <Toaster />
    </View>
  );
}

mount(TopicOverviewWorkersFixture);
