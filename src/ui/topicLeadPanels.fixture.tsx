import { mount, signal, Text, View } from "nsh";
import { Toaster } from "nsh-shadcn";

import type {
  EnvironmentId,
  GlobalIssueEntry,
  GlobalPullRequestEntry,
  IssueDetail,
  ProjectId,
  ProjectShell,
  PullRequestInfo,
  ThreadDetail,
  ThreadId,
  ThreadShell,
  TopicShell,
  TurnItemId,
} from "../contracts";
import { EnvironmentStore } from "../runtime/environmentStore";
import { ClientRegistry } from "../runtime/registry";
import { FileQuickPreviewDialog } from "./FileQuickPreviewDialog";
import { IssueDetailPanel, type RequestedIssueTarget } from "./IssueDetailPanel";
import { PullRequestPanel, type TargetPullRequestRequest } from "./PullRequestPanel";
import { Timeline } from "./Timeline";

const ENV_ID = "env-topic-panels" as EnvironmentId;
const SCRATCH_PROJECT_ID = "proj-scratch-panels" as ProjectId;
const USER_PROJECT_ID = "proj-user-primary" as ProjectId;
const SECONDARY_PROJECT_ID = "proj-user-secondary" as ProjectId;
const LEAD_THREAD_ID = "th-lead-panels" as ThreadId;
const ORDINARY_THREAD_ID = "th-ordinary-panels" as ThreadId;

const SINGLE_BOUND_TOPIC: TopicShell = {
  id: "topic-panels",
  slug: "topic-panels",
  title: "Topic Panels",
  briefMd: "Inspect PR and Issue panels.",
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
      topicId: "topic-panels",
      projectId: USER_PROJECT_ID,
      isPrimary: true,
      note: "",
      addedAt: "2026-12-26T10:00:00Z",
    },
  ],
  createdAt: "2026-12-26T10:00:00Z",
  updatedAt: "2026-12-26T10:00:00Z",
};

const MULTI_BOUND_TOPIC: TopicShell = {
  ...SINGLE_BOUND_TOPIC,
  revision: 2,
  projects: [
    ...SINGLE_BOUND_TOPIC.projects!,
    {
      topicId: "topic-panels",
      projectId: SECONDARY_PROJECT_ID,
      isPrimary: false,
      note: "",
      addedAt: "2026-12-26T10:05:00Z",
    },
  ],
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
    title: "cgear",
    workspaceRoot: "/repo/cgear",
    defaultModelSelection: null,
    archivedAt: null,
    createdAt: "2026-12-26T10:00:00Z",
    updatedAt: "2026-12-26T10:00:00Z",
  },
  {
    id: SECONDARY_PROJECT_ID,
    title: "cgear-docs",
    workspaceRoot: "/repo/cgear-docs",
    defaultModelSelection: null,
    archivedAt: null,
    createdAt: "2026-12-26T10:00:00Z",
    updatedAt: "2026-12-26T10:00:00Z",
  },
];

const LEAD_THREAD: ThreadShell = {
  id: LEAD_THREAD_ID,
  projectId: SCRATCH_PROJECT_ID,
  title: "Lead Thread",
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
  interactionMode: "plan",
  workspace: {
    mode: "shared",
    backend: "git-worktree",
    rootPath: "/tmp/topic-scratch-private",
    branch: "main",
  },
  lineage: {
    parentThreadId: null,
    relationshipToParent: null,
    rootThreadId: LEAD_THREAD_ID,
  },
  archivedAt: null,
  createdAt: "2026-12-26T10:00:00Z",
  updatedAt: "2026-12-26T10:00:00Z",
};

const ORDINARY_THREAD: ThreadShell = {
  ...LEAD_THREAD,
  id: ORDINARY_THREAD_ID,
  projectId: USER_PROJECT_ID,
  title: "Worker Thread",
  workspace: {
    mode: "worktree",
    backend: "git-worktree",
    rootPath: "/repo/cgear-wt",
    branch: "feat/worker",
  },
  lineage: {
    parentThreadId: null,
    relationshipToParent: null,
    rootThreadId: ORDINARY_THREAD_ID,
  },
};

const SAMPLE_PR: PullRequestInfo = {
  forge: "github",
  repo: "mimiqdev/cgear",
  number: 198,
  title: "Redesign TopicOverviewPage",
  state: "open",
  url: "https://github.com/mimiqdev/cgear/pull/198",
  headBranch: "feat/redesign-topic-overview-page",
  baseBranch: "main",
  headSha: "abc1234",
  author: "mimiqdev",
  body: "Overview redesign details.",
  reviewState: "none",
  ciStatus: "passing",
  checksPassed: 1,
  checksFailed: 0,
  checksPending: 0,
  checks: [],
  changedFiles: 1,
  additions: 10,
  deletions: 2,
  updatedAt: "2026-12-26T10:00:00Z",
};

const SECONDARY_PR: PullRequestInfo = {
  ...SAMPLE_PR,
  repo: "mimiqdev/cgear-docs",
  number: 301,
  title: "Update architecture guide",
  url: "https://github.com/mimiqdev/cgear-docs/pull/301",
  headBranch: "docs/architecture",
  baseBranch: "main",
  headSha: "def5678",
  body: "Docs PR body.",
  updatedAt: "2026-12-29T12:00:00Z",
};

const SAMPLE_ISSUE: IssueDetail = {
  forge: "github",
  host: "github.com",
  repository: "mimiqdev/cgear",
  number: 196,
  displayKey: "#196",
  title: "Topic Lead panel resolution",
  state: "open",
  url: "https://github.com/mimiqdev/cgear/issues/196",
  author: "mimiqdev",
  body: "Resolve bound primary project.",
  labels: [],
  assignees: [],
  commentCount: 0,
  comments: [],
  commentsTruncated: false,
  createdAt: "2026-12-26T10:00:00Z",
  updatedAt: "2026-12-26T10:00:00Z",
  closedAt: null,
  writable: true,
};

const SECONDARY_ISSUE: IssueDetail = {
  ...SAMPLE_ISSUE,
  repository: "mimiqdev/cgear-docs",
  number: 210,
  displayKey: "#210",
  title: "Fix broken docs nav link",
  url: "https://github.com/mimiqdev/cgear-docs/issues/210",
  body: "Docs nav link needs update.",
  updatedAt: "2026-12-29T11:00:00Z",
};

const GLOBAL_ISSUES: GlobalIssueEntry[] = [
  {
    projectId: USER_PROJECT_ID,
    projectTitle: "cgear",
    forge: "github",
    host: "github.com",
    repository: "mimiqdev/cgear",
    number: 196,
    url: "https://github.com/mimiqdev/cgear/issues/196",
    displayKey: "#196",
    title: "Topic Lead panel resolution",
    state: "open",
    labels: ["ui"],
    assignees: [],
    author: "mimiqdev",
    updatedAt: "2026-12-28T10:00:00Z",
    commentCount: 2,
    linkedThreads: [],
  },
  {
    projectId: USER_PROJECT_ID,
    projectTitle: "cgear",
    forge: "github",
    host: "github.com",
    repository: "mimiqdev/cgear",
    number: 150,
    url: "https://github.com/mimiqdev/cgear/issues/150",
    displayKey: "#150",
    title: "Old closed issue",
    state: "closed",
    labels: [],
    assignees: [],
    author: "mimiqdev",
    updatedAt: "2026-12-20T10:00:00Z",
    commentCount: 0,
    linkedThreads: [],
  },
  {
    projectId: SECONDARY_PROJECT_ID,
    projectTitle: "cgear-docs",
    forge: "github",
    host: "github.com",
    repository: "mimiqdev/cgear-docs",
    number: 210,
    url: "https://github.com/mimiqdev/cgear-docs/issues/210",
    displayKey: "#210",
    title: "Fix broken docs nav link",
    state: "open",
    labels: ["docs"],
    assignees: [],
    author: "alice",
    updatedAt: "2026-12-29T11:00:00Z",
    commentCount: 1,
    linkedThreads: [],
  },
  // Duplicate of cgear#196 returned via secondary project to verify deduplication.
  {
    projectId: SECONDARY_PROJECT_ID,
    projectTitle: "cgear-docs",
    forge: "github",
    host: "github.com",
    repository: "mimiqdev/cgear",
    number: 196,
    url: "https://github.com/mimiqdev/cgear/issues/196",
    displayKey: "#196",
    title: "Topic Lead panel resolution",
    state: "open",
    labels: ["ui"],
    assignees: [],
    author: "mimiqdev",
    updatedAt: "2026-12-27T10:00:00Z",
    commentCount: 2,
    linkedThreads: [],
  },
];

const GLOBAL_PRS: GlobalPullRequestEntry[] = [
  {
    projectId: USER_PROJECT_ID,
    projectTitle: "cgear",
    forge: "github",
    host: "github.com",
    repository: "mimiqdev/cgear",
    number: 198,
    title: "Redesign TopicOverviewPage",
    url: "https://github.com/mimiqdev/cgear/pull/198",
    state: "open",
    headBranch: "feat/redesign-topic-overview-page",
    baseBranch: "main",
    reviewState: "approved",
    ciStatus: "passing",
    checksPassed: 1,
    checksFailed: 0,
    checksPending: 0,
    author: "mimiqdev",
    updatedAt: "2026-12-28T10:00:00Z",
    linkedThreads: [],
  },
  {
    projectId: USER_PROJECT_ID,
    projectTitle: "cgear",
    forge: "github",
    host: "github.com",
    repository: "mimiqdev/cgear",
    number: 180,
    title: "Merged sidebar cleanup",
    url: "https://github.com/mimiqdev/cgear/pull/180",
    state: "merged",
    headBranch: "chore/sidebar",
    baseBranch: "main",
    reviewState: "approved",
    ciStatus: "passing",
    checksPassed: 2,
    checksFailed: 0,
    checksPending: 0,
    author: "mimiqdev",
    updatedAt: "2026-12-22T10:00:00Z",
    linkedThreads: [],
  },
  {
    projectId: SECONDARY_PROJECT_ID,
    projectTitle: "cgear-docs",
    forge: "github",
    host: "github.com",
    repository: "mimiqdev/cgear-docs",
    number: 301,
    title: "Update architecture guide",
    url: "https://github.com/mimiqdev/cgear-docs/pull/301",
    state: "open",
    headBranch: "docs/architecture",
    baseBranch: "main",
    reviewState: "review_required",
    ciStatus: "pending",
    checksPassed: 0,
    checksFailed: 0,
    checksPending: 1,
    author: "alice",
    updatedAt: "2026-12-29T12:00:00Z",
    linkedThreads: [],
  },
];

const LEAD_DETAIL: ThreadDetail = {
  thread: LEAD_THREAD,
  runs: [],
  items: [
    {
      type: "assistant_message",
      id: "msg-lead-plan" as TurnItemId,
      threadId: LEAD_THREAD_ID,
      runId: null,
      text: [
        "See [Issue #196](https://github.com/mimiqdev/cgear/issues/196) and README.md for context.",
        "",
        "<proposed_plan>",
        "# Sample Plan",
        "- Verify Lead guards",
        "</proposed_plan>",
      ].join("\n"),
      streaming: false,
      createdAt: "2026-12-26T10:01:00Z",
      updatedAt: "2026-12-26T10:01:00Z",
    },
  ],
  pendingRequests: [],
  delegatedTasks: [],
  checkpoints: [],
  seq: 1,
};

function TopicLeadPanelsFixture() {
  const activeTab = signal<
    "pr" | "pr-direct" | "issue" | "issue-direct" | "timeline" | "preview"
  >("pr");
  const targetPr = signal<TargetPullRequestRequest | null>({ reference: "#198", nonce: 1 });
  const targetIssue = signal<RequestedIssueTarget | null>({ number: 196, nonce: 1 });
  const isBound = signal(true);
  const previewOpen = signal(false);
  const recorded = signal<string[]>([]);
  const overviewClicks = signal(0);
  const openedIssues = signal<string[]>([]);
  const clearedPrCount = signal(0);
  const clearedIssueCount = signal(0);
  const record = (entry: string) => recorded.update((prev) => [...prev, entry]);

  const store = new EnvironmentStore(ENV_ID);
  store.projects.set(PROJECTS);
  store.topics.set([SINGLE_BOUND_TOPIC]);
  store.threads.set([LEAD_THREAD, ORDINARY_THREAD]);
  store.threadDetails.set(LEAD_THREAD_ID, LEAD_DETAIL);
  store.activeThreadId.set(LEAD_THREAD_ID);

  const registry = new ClientRegistry();
  const regAny = registry as unknown as {
    connections: Map<EnvironmentId, { store: EnvironmentStore }>;
    activeEnvironmentId: { set(v: EnvironmentId): void };
    activeProjectId: { set(v: ProjectId): void };
    activeThreadId: { set(v: ThreadId): void };
    environments: { set(v: unknown[]): void };
  };
  regAny.environments.set([
    {
      environmentId: ENV_ID,
      displayName: "Local",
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
  regAny.activeThreadId.set(LEAD_THREAD_ID);

  registry.fetchThreadPullRequest = async (_env, threadId) => {
    record(`fetchThreadPullRequest:${threadId}`);
    return { branch: "main", fetchedAt: "2026-12-30T00:00:00Z" };
  };
  registry.fetchThreadPullRequests = async (_env, threadId) => {
    record(`fetchThreadPullRequests:${threadId}`);
    if (threadId === LEAD_THREAD_ID) {
      return {
        pullRequests: [
          {
            threadId: LEAD_THREAD_ID,
            host: "github.com",
            repository: SAMPLE_PR.repo,
            number: SAMPLE_PR.number,
            url: SAMPLE_PR.url,
            source: "manual",
            linkedAt: "2026-12-30T00:00:00Z",
            snapshot: SAMPLE_PR,
            watch: {
              startedAt: "2026-12-30T00:00:00Z",
              headSha: SAMPLE_PR.headSha ?? null,
              failedChecks: [],
              passed: false,
              passedChecks: [],
              remarksThrough: "2026-12-30T00:00:00Z",
              remarkIds: [],
              conflicting: false,
              wakes: 0,
              until: "merged",
            },
          },
        ],
      };
    }
    return { pullRequests: [] };
  };
  registry.fetchPullRequestDiscussions = async (_env, threadId) => {
    record(`fetchPullRequestDiscussions:${threadId}`);
    return { kind: "threads", threads: [], nextCursor: null };
  };
  registry.fetchPullRequestActivity = async (_env, threadId, _pr, kind) => {
    record(`fetchPullRequestActivity:${threadId}:${kind}`);
    return {
      number: SAMPLE_PR.number,
      headBranch: SAMPLE_PR.headBranch,
      kind,
      entries: [],
      nextCursor: null,
    };
  };
  registry.fetchPullRequestDiff = async (_env, threadId) => {
    record(`fetchPullRequestDiff:${threadId}`);
    return {
      forge: "github",
      repo: SAMPLE_PR.repo,
      number: SAMPLE_PR.number,
      files: [],
      truncated: false,
      totalFiles: 0,
      totalAdditions: 0,
      totalDeletions: 0,
    };
  };
  registry.listGlobalIssues = async (_env, options) => {
    const pid = options?.projectId ?? "ALL";
    const state = options?.state ?? "open";
    record(`listGlobalIssues:${pid}:${state}`);
    const filtered = GLOBAL_ISSUES.filter((issue) => {
      if (options?.projectId && issue.projectId !== options.projectId) return false;
      if (state !== "all" && issue.state !== state) return false;
      return true;
    });
    return { issues: filtered, errors: [], truncated: false };
  };
  registry.listGlobalPullRequests = async (_env, options) => {
    const pid = options?.projectId ?? "ALL";
    const state = options?.state ?? "open";
    record(`listGlobalPullRequests:${pid}:${state}`);
    const filtered = GLOBAL_PRS.filter((pr) => {
      if (options?.projectId && pr.projectId !== options.projectId) return false;
      if (state === "open") return pr.state === "open" || pr.state === "draft";
      if (state !== "all" && pr.state !== state) return false;
      return true;
    });
    return { pullRequests: filtered, errors: [], truncated: false };
  };
  registry.readThreadIssue = async (_env, threadId, number) => {
    record(`readThreadIssue:${threadId}:${number}`);
    return SAMPLE_ISSUE;
  };
  registry.watchThreadPullRequest = async (_env, threadId) => {
    record(`watchThreadPullRequest:${threadId}`);
    return {
      host: "github.com",
      repository: SAMPLE_PR.repo,
      number: SAMPLE_PR.number,
      url: SAMPLE_PR.url,
      watching: true,
      wasWatching: false,
    };
  };
  registry.unwatchThreadPullRequest = async (_env, threadId) => {
    record(`unwatchThreadPullRequest:${threadId}`);
    return {
      host: "github.com",
      repository: SAMPLE_PR.repo,
      number: SAMPLE_PR.number,
      url: SAMPLE_PR.url,
      watching: false,
      wasWatching: true,
    };
  };
  registry.readFile = async (_env, threadId, path) => {
    record(`readFile:${threadId}:${path}`);
    return {
      path,
      exists: true,
      binary: false,
      content: "# C-Gear\nHello from bound project.\n",
      sha256: "abc123",
      sizeBytes: 34,
      truncated: false,
    };
  };
  registry.readProjectFile = async (_env, projectId, path) => {
    record(`readProjectFile:${projectId}:${path}`);
    if (projectId === SCRATCH_PROJECT_ID) {
      throw new Error("Topic scratch projects cannot be accessed directly via project endpoints.");
    }
    return {
      path,
      exists: true,
      binary: false,
      content: "# C-Gear\nHello from bound project.\n",
      sha256: "abc123",
      sizeBytes: 34,
      truncated: false,
    };
  };

  registry.resolveProjectPullRequest = async (_env, projectId, ref) => {
    record(`resolveProjectPullRequest:${projectId}:${ref}`);
    if (projectId === SCRATCH_PROJECT_ID) {
      throw new Error("Topic scratch projects cannot be accessed directly via project endpoints.");
    }
    if (projectId === SECONDARY_PROJECT_ID || ref === "#301") {
      return SECONDARY_PR;
    }
    return SAMPLE_PR;
  };
  registry.fetchProjectPullRequestDiscussions = async (_env, projectId) => {
    record(`fetchProjectPullRequestDiscussions:${projectId}`);
    return { kind: "threads", threads: [], nextCursor: null };
  };
  registry.fetchProjectPullRequestActivity = async (_env, projectId, pr, kind) => {
    record(`fetchProjectPullRequestActivity:${projectId}:${kind}`);
    return {
      number: pr.number,
      headBranch: pr.headBranch,
      kind,
      entries: [],
    };
  };
  registry.fetchProjectPullRequestDiff = async (_env, projectId) => {
    record(`fetchProjectPullRequestDiff:${projectId}`);
    return {
      forge: "github",
      repo: projectId === SECONDARY_PROJECT_ID ? SECONDARY_PR.repo : SAMPLE_PR.repo,
      number: projectId === SECONDARY_PROJECT_ID ? SECONDARY_PR.number : SAMPLE_PR.number,
      files: [],
      truncated: false,
      totalFiles: 0,
      totalAdditions: 0,
      totalDeletions: 0,
    };
  };
  registry.readProjectIssue = async (_env, projectId, number) => {
    record(`readProjectIssue:${projectId}:${number}`);
    if (projectId === SCRATCH_PROJECT_ID) {
      throw new Error("Topic scratch projects cannot be accessed directly via project endpoints.");
    }
    if (projectId === SECONDARY_PROJECT_ID || number === 210) {
      return SECONDARY_ISSUE;
    }
    return SAMPLE_ISSUE;
  };

  const setUnbound = () => {
    recorded.set([]);
    isBound.set(false);
    regAny.activeThreadId.set(LEAD_THREAD_ID);
    store.activeThreadId.set(LEAD_THREAD_ID);
    store.topics.set([
      {
        ...SINGLE_BOUND_TOPIC,
        projects: [],
        revision: SINGLE_BOUND_TOPIC.revision + 1,
      },
    ]);
  };

  const setSingleBound = () => {
    recorded.set([]);
    isBound.set(true);
    regAny.activeThreadId.set(LEAD_THREAD_ID);
    store.activeThreadId.set(LEAD_THREAD_ID);
    store.projects.set(PROJECTS);
    store.topics.set([SINGLE_BOUND_TOPIC]);
  };

  const setMultiBound = () => {
    recorded.set([]);
    isBound.set(true);
    regAny.activeThreadId.set(LEAD_THREAD_ID);
    store.activeThreadId.set(LEAD_THREAD_ID);
    store.projects.set(PROJECTS);
    store.topics.set([MULTI_BOUND_TOPIC]);
  };

  const setOrdinaryThread = () => {
    recorded.set([]);
    isBound.set(true);
    regAny.activeProjectId.set(USER_PROJECT_ID);
    regAny.activeThreadId.set(ORDINARY_THREAD_ID);
    store.activeThreadId.set(ORDINARY_THREAD_ID);
  };

  return (
    <View class="h-full w-full flex-col bg-background">
      <View class="flex-row flex-wrap gap-2 border-b border-border p-1">
        <View
          role="button"
          focusable
          testID="tab-pr"
          onPress={() => {
            targetPr.set({ reference: "#198", nonce: Date.now() });
            activeTab.set("pr");
          }}
        >
          <Text class="text-xs">PR</Text>
        </View>
        <View
          role="button"
          focusable
          testID="tab-pr-direct"
          onPress={() => {
            recorded.set([]);
            targetPr.set(null);
            activeTab.set("pr-direct");
          }}
        >
          <Text class="text-xs">PR Direct</Text>
        </View>
        <View
          role="button"
          focusable
          testID="tab-issue"
          onPress={() => {
            targetIssue.set({ number: 196, nonce: Date.now() });
            activeTab.set("issue");
          }}
        >
          <Text class="text-xs">Issue</Text>
        </View>
        <View
          role="button"
          focusable
          testID="tab-issue-direct"
          onPress={() => {
            recorded.set([]);
            targetIssue.set(null);
            activeTab.set("issue-direct");
          }}
        >
          <Text class="text-xs">Issue Direct</Text>
        </View>
        <View role="button" focusable testID="tab-timeline" onPress={() => activeTab.set("timeline")}>
          <Text class="text-xs">Timeline</Text>
        </View>
        <View
          role="button"
          focusable
          testID="tab-preview"
          onPress={() => {
            recorded.set([]);
            activeTab.set("preview");
            previewOpen.set(true);
          }}
        >
          <Text class="text-xs">Preview</Text>
        </View>
        <View role="button" focusable testID="set-bound" onPress={setSingleBound}>
          <Text class="text-xs">Bind1</Text>
        </View>
        <View role="button" focusable testID="set-multi-bound" onPress={setMultiBound}>
          <Text class="text-xs">Bind2</Text>
        </View>
        <View role="button" focusable testID="set-unbound" onPress={setUnbound}>
          <Text class="text-xs">Unbind</Text>
        </View>
        <View role="button" focusable testID="set-ordinary" onPress={setOrdinaryThread}>
          <Text class="text-xs">Ordinary</Text>
        </View>
        <Text testID="overview-clicks" class="text-[10px]">
          {() => String(overviewClicks())}
        </Text>
        <Text testID="cleared-pr" class="text-[10px]">
          {() => String(clearedPrCount())}
        </Text>
        <Text testID="cleared-issue" class="text-[10px]">
          {() => String(clearedIssueCount())}
        </Text>
        <Text testID="opened-issues" class="text-[10px]">
          {() => openedIssues().join("|") || "NONE"}
        </Text>
        <Text testID="recorded-calls" class="text-[10px]">
          {() => recorded().join("|") || "NONE"}
        </Text>
      </View>

      <View class="flex-1 min-h-0 flex-col">
        <If when={activeTab() === "pr" || activeTab() === "pr-direct"}>
          <PullRequestPanel
            registry={registry}
            targetPullRequest={targetPr()}
            onClearTargetPullRequest={() => {
              clearedPrCount.update((n) => n + 1);
              targetPr.set(null);
            }}
            onOpenTopicOverview={() => overviewClicks.update((n) => n + 1)}
          />
        </If>
        <If when={activeTab() === "issue" || activeTab() === "issue-direct"}>
          <IssueDetailPanel
            registry={registry}
            targetIssue={targetIssue()}
            onClearTargetIssue={() => {
              clearedIssueCount.update((n) => n + 1);
              targetIssue.set(null);
            }}
            onOpenTopicOverview={() => overviewClicks.update((n) => n + 1)}
          />
        </If>
        <If when={activeTab() === "timeline"}>
          <Timeline
            registry={registry}
            onOpenIssue={(issue) =>
              openedIssues.update((prev) => [...prev, `${issue.host}/${issue.repository}#${issue.number}`])
            }
            onOpenTopicOverview={() => overviewClicks.update((n) => n + 1)}
          />
        </If>
        <If when={activeTab() === "preview" && previewOpen()}>
          <FileQuickPreviewDialog
            target={{ path: "README.md" }}
            workspaceRoot={isBound() ? "/repo/cgear" : null}
            projectTitle={isBound() ? "cgear" : null}
            needsBoundProject={!isBound()}
            onOpenTopicOverview={() => overviewClicks.update((n) => n + 1)}
            readFile={(path) => registry.readProjectFile(ENV_ID, USER_PROJECT_ID, path)}
            onClose={() => previewOpen.set(false)}
          />
        </If>
      </View>
      <Toaster />
    </View>
  );
}

mount(TopicLeadPanelsFixture);
