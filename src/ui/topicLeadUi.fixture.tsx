import { mount, signal, Text, View } from "nsh";
import { Toaster } from "nsh-shadcn";

import type {
  EnvironmentId,
  ProjectId,
  ProjectShell,
  ProviderInstanceDescriptor,
  ThreadId,
  ThreadShell,
  TopicShell,
} from "../contracts";
import { ClientRegistry } from "../runtime/registry";
import { EnvironmentStore } from "../runtime/environmentStore";
import { BranchToolbar } from "./BranchToolbar";
import { ChangesTab } from "./ChangesTab";
import { ChatComposer } from "./ChatComposer";
import { ChatHeader } from "./ChatHeader";
import { FilesTab } from "./FilesTab";
import { TerminalTab } from "./TerminalTab";

const ENV_ID = "env-topic-test" as EnvironmentId;
const SCRATCH_PROJECT_ID = "proj-scratch-1" as ProjectId;
const USER_PROJECT_ID = "proj-user-1" as ProjectId;
const LEAD_THREAD_ID = "th-lead-1" as ThreadId;
const WORKER_THREAD_ID = "th-worker-1" as ThreadId;
const NORMAL_THREAD_ID = "th-normal-1" as ThreadId;

const PROVIDER: ProviderInstanceDescriptor = {
  instanceId: "codex",
  driver: "codex",
  displayName: "Codex",
  enabled: true,
  status: { type: "ready" },
  capabilities: {
    sessions: {
      supportsModelSwitchInSession: true,
      supportsRuntimeModeSwitchInSession: true,
      canResumeAfterRestart: true,
    },
    turns: {
      supportsInterrupt: true,
      supportsActiveSteering: true,
      supportsQueuedMessages: true,
      emitsTurnStarted: true,
      emitsTurnCompleted: true,
    },
    streaming: {
      streamsAssistantText: true,
      streamsReasoning: true,
      streamsToolOutput: true,
    },
    tools: {
      emitsToolStarted: true,
      emitsToolCompleted: true,
      supportsMcpTools: true,
    },
    approvals: {
      supportsCommandApproval: true,
      supportsFileChangeApproval: true,
      supportsStructuredQuestions: true,
    },
    runtimePolicyEnforcement: "native",
    leadEnforcement: "enforced",
  },
  models: [{ id: "gpt-5.4", label: "GPT-5.4", isDefault: true, options: [] }],
};

const TOPIC: TopicShell = {
  id: "topic-1",
  slug: "long-topic-migration",
  title: "Very Long Topic Lead Coordination Title For Narrow Three Pane Layout Verification",
  briefMd: "Coordinate workers safely.",
  briefRevision: 1,
  leadThreadId: LEAD_THREAD_ID,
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
      topicId: "topic-1",
      projectId: USER_PROJECT_ID,
      isPrimary: true,
      note: "",
      addedAt: "2026-12-26T10:00:00Z",
    },
    {
      topicId: "topic-1",
      projectId: "proj-user-2" as ProjectId,
      isPrimary: false,
      note: "",
      addedAt: "2026-12-26T10:00:00Z",
    },
  ],
  createdAt: "2026-12-26T10:00:00Z",
  updatedAt: "2026-12-26T10:00:00Z",
};

const PROJECTS: ProjectShell[] = [
  {
    id: SCRATCH_PROJECT_ID,
    title: "Topic Scratch Workspace",
    workspaceRoot: "/tmp/topic-scratch-private",
    defaultModelSelection: null,
    archivedAt: null,
    createdAt: "2026-12-26T10:00:00Z",
    updatedAt: "2026-12-26T10:00:00Z",
  },
  {
    id: USER_PROJECT_ID,
    title: "mmq-studio",
    workspaceRoot: "/repo/mmq-studio",
    defaultModelSelection: null,
    archivedAt: null,
    createdAt: "2026-12-26T10:00:00Z",
    updatedAt: "2026-12-26T10:00:00Z",
  },
  {
    id: "proj-user-2" as ProjectId,
    title: "other-repo",
    workspaceRoot: "/repo/other",
    defaultModelSelection: null,
    archivedAt: null,
    createdAt: "2026-12-26T10:00:00Z",
    updatedAt: "2026-12-26T10:00:00Z",
  },
];

function makeThread(
  id: ThreadId,
  projectId: ProjectId,
  title: string,
  overrides: Partial<ThreadShell> = {},
): ThreadShell {
  return {
    id,
    projectId,
    title,
    createdBy: "user",
    creationSource: "client",
    status: "idle",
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
      rootPath:
        projectId === SCRATCH_PROJECT_ID
          ? "/tmp/topic-scratch-private"
          : "/repo/mmq-studio",
      branch: "main",
    },
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: id,
    },
    createdAt: "2026-12-26T10:00:00Z",
    updatedAt: "2026-12-26T10:00:00Z",
    archivedAt: null,
    ...overrides,
  };
}

const THREADS: ThreadShell[] = [
  makeThread(
    LEAD_THREAD_ID,
    SCRATCH_PROJECT_ID,
    "Very Long Topic Lead Coordination Title For Narrow Three Pane Layout Verification",
    { status: "running", workspace: undefined },
  ),
  makeThread(WORKER_THREAD_ID, USER_PROJECT_ID, "Worker: Implement API", {
    attachedTopicId: TOPIC.id,
    lineage: {
      parentThreadId: LEAD_THREAD_ID,
      relationshipToParent: "subagent",
      rootThreadId: LEAD_THREAD_ID,
    },
  }),
  makeThread(NORMAL_THREAD_ID, USER_PROJECT_ID, "Normal Feature Thread"),
];

export default function TopicLeadUiFixture() {
  const counts = signal<string[]>([]);
  const overviewClicks = signal(0);
  const topicViewMode = signal<"chat" | "overview">("chat");
  const mode = signal<"lead" | "worker" | "normal">("lead");
  const activeTab = signal<"changes" | "files" | "terminal">("changes");

  const recordCall = (name: string) => {
    counts.update((prev) => [...prev, name]);
  };

  const store = new EnvironmentStore(ENV_ID);
  store.connectionState.set("connected");
  store.projects.set(PROJECTS);
  store.threads.set(THREADS);
  store.providers.set([PROVIDER]);
  store.topics.set([TOPIC]);
  store.peerLinks.set([]);
  store.pendingAttention.set([]);
  store.activeThreadId.set(LEAD_THREAD_ID);

  // Intercept stream subscriptions on the store.
  const origVcsStatusWatch = store.vcsStatusStreams.watch.bind(store.vcsStatusStreams);
  store.vcsStatusStreams.watch = (tid, cb) => {
    recordCall(`ws:vcsStatus:${tid}`);
    return origVcsStatusWatch(tid, cb);
  };
  const origObserveRefs = store.vcsStatusStreams.observeRefs.bind(store.vcsStatusStreams);
  store.vcsStatusStreams.observeRefs = (tid, cb) => {
    recordCall(`ws:vcsRefs:${tid}`);
    return origObserveRefs(tid, cb);
  };
  const origVcsBranchWatch = store.vcsBranchStreams.watch.bind(store.vcsBranchStreams);
  store.vcsBranchStreams.watch = (tid, cb) => {
    recordCall(`ws:vcsBranch:${tid}`);
    return origVcsBranchWatch(tid, cb);
  };

  const registry = new ClientRegistry();
  // Wire the seeded in-memory store directly onto the registry for isolated UI testing.
  const regAny = registry as unknown as {
    connections: Map<EnvironmentId, { environmentId: EnvironmentId; saved: unknown; store: EnvironmentStore }>;
    activeEnvironmentId: { set: (v: EnvironmentId | null) => void };
    activeProjectId: { set: (v: ProjectId | null) => void };
    activeThreadId: { set: (v: ThreadId | null) => void };
    environments: { set: (v: unknown[]) => void };
  };
  const savedEnv = {
    environmentId: ENV_ID,
    displayName: "Studio Host",
    host: "127.0.0.1",
    port: 7319,
    scheme: "http",
    sessionId: "sess-1",
    maxRuntimeMode: "full-access",
    scopes: ["orchestration:read", "orchestration:operate"],
    expiresAt: "2027-01-01T00:00:00Z",
    lastConnectedAt: null,
  };
  regAny.environments.set([savedEnv]);
  regAny.connections.set(ENV_ID, {
    environmentId: ENV_ID,
    saved: savedEnv,
    store,
  });
  regAny.activeEnvironmentId.set(ENV_ID);
  regAny.activeProjectId.set(SCRATCH_PROJECT_ID);
  regAny.activeThreadId.set(LEAD_THREAD_ID);

  // Instrument workspace HTTP methods to record calls cleanly.
  registry.listVcsBranches = async () => {
    recordCall("http:listVcsBranches");
    return {
      isRepo: true,
      hasPrimaryRemote: false,
      current: "main",
      branches: [],
      hasMore: false,
      refsRevision: 1,
    };
  };
  registry.fetchVcsStatus = async () => {
    recordCall("http:fetchVcsStatus");
    return {
      rootPath: "/repo/cgear",
      hasPrimaryRemote: false,
      isDefaultRef: true,
      hasUpstream: false,
      aheadOfDefaultCount: 0,
      branch: "main",
      entries: [],
      ahead: 0,
      behind: 0,
    };
  };
  registry.fetchVcsDiff = async () => {
    recordCall("http:fetchVcsDiff");
    return {
      scope: "working",
      staged: false,
      ignoreWhitespace: false,
      patch: "",
      truncated: false,
      binary: false,
    };
  };
  registry.fetchCheckpoints = async () => {
    recordCall("http:fetchCheckpoints");
    return [];
  };
  registry.listVcsCommits = async () => {
    recordCall("http:listVcsCommits");
    return { isRepo: true, commits: [], truncated: false };
  };
  registry.listFiles = async () => {
    recordCall("http:listFiles");
    return [];
  };
  registry.searchFiles = async () => {
    recordCall("http:searchFiles");
    return { matches: [], truncated: false };
  };
  registry.searchFileEntries = async () => {
    recordCall("http:searchFileEntries");
    return { query: "", matches: [], truncated: false };
  };
  registry.readFile = async (_env, _tid, path) => {
    recordCall("http:readFile");
    return { path, exists: true, binary: false, content: "", sha256: "abc", sizeBytes: 0, truncated: false };
  };
  registry.listTerminals = async () => {
    recordCall("http:listTerminals");
    return [
      {
        id: "term-a" as never,
        threadId: LEAD_THREAD_ID,
        cwd: "/repo/mmq-studio",
        shell: "/bin/sh",
        cols: 80,
        rows: 24,
        running: true,
        createdAt: "2026-12-26T10:00:00Z",
      },
    ];
  };
  registry.attachTerminal = async (_env, _tid, id) => {
    recordCall(`attachTerminal:${id}`);
    return undefined;
  };
  registry.fetchThreadPullRequest = async () => {
    return { fetchedAt: "" };
  };
  const baseGetThreadPullRequest = registry.getThreadPullRequest.bind(registry);
  registry.getThreadPullRequest = (envId, threadId) => {
    if (threadId === LEAD_THREAD_ID) {
      return {
        branch: "main",
        fetchedAt: "2026-12-30T00:00:00Z",
        pullRequest: {
          forge: "github",
          repo: "mimiqdev/cgear",
          number: 255,
          title: "Cached PR from cold load",
          state: "open",
          url: "https://github.com/mimiqdev/cgear/pull/255",
          headBranch: "fix/topic-lead-pr-tab-scratch-guard",
          baseBranch: "main",
          reviewState: "none",
          ciStatus: "none",
          checksPassed: 0,
          checksFailed: 0,
          checksPending: 0,
          checks: [],
        },
      };
    }
    return baseGetThreadPullRequest(envId, threadId);
  };
  registry.listProjectScripts = async () => {
    return { revision: "r1", scripts: [], warnings: [] };
  };

  const selectMode = (next: "lead" | "worker" | "normal") => {
    mode.set(next);
    if (next === "lead") {
      store.activeThreadId.set(LEAD_THREAD_ID);
      regAny.activeProjectId.set(SCRATCH_PROJECT_ID);
      regAny.activeThreadId.set(LEAD_THREAD_ID);
    } else if (next === "worker") {
      store.activeThreadId.set(WORKER_THREAD_ID);
      regAny.activeProjectId.set(USER_PROJECT_ID);
      regAny.activeThreadId.set(WORKER_THREAD_ID);
    } else {
      store.activeThreadId.set(NORMAL_THREAD_ID);
      regAny.activeProjectId.set(USER_PROJECT_ID);
      regAny.activeThreadId.set(NORMAL_THREAD_ID);
    }
  };

  const toggleLeadMode = () => {
    const current = store.topics()[0]!;
    store.topics.set([
      {
        ...current,
        leadMode: current.leadMode === "full" ? "read_only" : "full",
        revision: current.revision + 1,
      },
    ]);
  };

  const setLeadBound = (bound: boolean) => {
    counts.set([]);
    const current = store.topics()[0]!;
    store.topics.set([
      {
        ...current,
        projects: bound ? TOPIC.projects : [],
        revision: current.revision + 1,
      },
    ]);
  };

  const setPrimaryProject = (projectId: ProjectId) => {
    counts.set([]);
    const current = store.topics()[0]!;
    store.topics.set([
      {
        ...current,
        projects: (current.projects ?? []).map((b) => ({
          ...b,
          isPrimary: b.projectId === projectId,
        })),
        revision: current.revision + 1,
      },
    ]);
  };

  return (
    <View class="h-full w-full flex-col bg-background">
      <View class="flex-row flex-wrap gap-2 border-b border-border p-1">
        <View role="button" focusable testID="switch-lead" onPress={() => selectMode("lead")}>
          <Text class="text-xs">Lead</Text>
        </View>
        <View role="button" focusable testID="toggle-lead-mode" onPress={toggleLeadMode}>
          <Text class="text-xs">ToggleLeadMode</Text>
        </View>
        <View role="button" focusable testID="set-lead-unbound" onPress={() => setLeadBound(false)}>
          <Text class="text-xs">Unbind</Text>
        </View>
        <View role="button" focusable testID="set-lead-bound" onPress={() => setLeadBound(true)}>
          <Text class="text-xs">Bind</Text>
        </View>
        <View
          role="button"
          focusable
          testID="set-primary-b"
          onPress={() => setPrimaryProject("proj-user-2" as ProjectId)}
        >
          <Text class="text-xs">PrimaryB</Text>
        </View>
        <View role="button" focusable testID="switch-worker" onPress={() => selectMode("worker")}>
          <Text class="text-xs">Worker</Text>
        </View>
        <View role="button" focusable testID="switch-normal" onPress={() => selectMode("normal")}>
          <Text class="text-xs">Normal</Text>
        </View>
        <View role="button" focusable testID="tab-changes" onPress={() => activeTab.set("changes")}>
          <Text class="text-xs">Changes</Text>
        </View>
        <View role="button" focusable testID="tab-files" onPress={() => activeTab.set("files")}>
          <Text class="text-xs">Files</Text>
        </View>
        <View role="button" focusable testID="tab-terminal" onPress={() => activeTab.set("terminal")}>
          <Text class="text-xs">Terminal</Text>
        </View>
        <Text testID="active-mode" class="text-[10px]">
          {() => mode()}
        </Text>
        <Text testID="overview-clicks" class="text-[10px]">
          {() => String(overviewClicks())}
        </Text>
        <Text testID="recorded-calls" class="text-[10px]">
          {() => counts().join(",") || "NONE"}
        </Text>
      </View>

      <View class="w-full" style={{ width: 464 }} testID="chat-header-wrapper">
        <ChatHeader
          registry={registry}
          topicViewMode={topicViewMode}
          onChangeTopicViewMode={(next) => topicViewMode.set(next)}
          inspectorOpen={true}
        />
      </View>

      <View class="flex-1 min-h-0 flex-row">
        <View class="w-[320px] min-h-0 border-r border-border">
          <If when={activeTab() === "changes"}>
            <ChangesTab
              registry={registry}
              onOpenTopicOverview={() => overviewClicks.update((n) => n + 1)}
            />
          </If>
          <If when={activeTab() === "files"}>
            <FilesTab
              registry={registry}
              onOpenTopicOverview={() => overviewClicks.update((n) => n + 1)}
            />
          </If>
          <If when={activeTab() === "terminal"}>
            <TerminalTab
              registry={registry}
              onOpenTopicOverview={() => overviewClicks.update((n) => n + 1)}
            />
          </If>
        </View>

        <View class="flex-1 min-w-0 flex-col justify-end p-2">
          <ChatComposer registry={registry} />
          <View class="pt-1" testID="standalone-branch-toolbar">
            <BranchToolbar registry={registry} />
          </View>
        </View>
      </View>
      <Toaster />
    </View>
  );
}

mount(TopicLeadUiFixture);
