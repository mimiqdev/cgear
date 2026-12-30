import { mount, signal, Text, View } from "nsh";
import { Toaster } from "nsh-shadcn";

import type {
  EnvironmentId,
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
import { IssueDetailPanel } from "./IssueDetailPanel";
import { PullRequestPanel } from "./PullRequestPanel";
import { Timeline } from "./Timeline";

const ENV_ID = "env-topic-panels" as EnvironmentId;
const SCRATCH_PROJECT_ID = "proj-scratch-panels" as ProjectId;
const USER_PROJECT_ID = "proj-user-primary" as ProjectId;
const LEAD_THREAD_ID = "th-lead-panels" as ThreadId;

const BOUND_TOPIC: TopicShell = {
  id: "topic-panels",
  slug: "topic-panels",
  title: "Topic Panels",
  briefMd: "Inspect PR and Issue panels.",
  briefRevision: 1,
  leadThreadId: LEAD_THREAD_ID,
  leadMode: "read_only",
  strictEnforcement: true,
  workerRuntimeCeiling: "full-access",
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
  const activeTab = signal<"pr" | "pr-direct" | "pr-delayed-topic" | "issue" | "timeline" | "preview">("pr");
  const isBound = signal(true);
  const previewOpen = signal(false);
  const recorded = signal<string[]>([]);
  const overviewClicks = signal(0);
  const openedIssues = signal<string[]>([]);
  const record = (entry: string) => recorded.update((prev) => [...prev, entry]);

  const store = new EnvironmentStore(ENV_ID);
  store.projects.set(PROJECTS);
  store.topics.set([BOUND_TOPIC]);
  store.threads.set([LEAD_THREAD]);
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

  const hasSeededPr = signal(false);
  const baseGetThreadPullRequest = registry.getThreadPullRequest.bind(registry);
  registry.getThreadPullRequest = (envId, threadId) => {
    if (hasSeededPr() && threadId === LEAD_THREAD_ID) {
      return { branch: "main", fetchedAt: "2026-12-30T00:00:00Z", pullRequest: SAMPLE_PR };
    }
    return baseGetThreadPullRequest(envId, threadId);
  };
  const baseClearThreadPullRequest = registry.clearThreadPullRequest.bind(registry);
  registry.clearThreadPullRequest = (envId, threadId) => {
    hasSeededPr.set(false);
    record(`clearThreadPullRequest:${threadId}`);
    baseClearThreadPullRequest(envId, threadId);
  };
  registry.fetchThreadPullRequest = async (_env, threadId) => {
    record(`fetchThreadPullRequest:${threadId}`);
    return { branch: "main", fetchedAt: "2026-12-30T00:00:00Z" };
  };
  registry.fetchThreadPullRequests = async (_env, threadId) => {
    record(`fetchThreadPullRequests:${threadId}`);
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
    return SAMPLE_PR;
  };
  registry.fetchProjectPullRequestDiscussions = async (_env, projectId) => {
    record(`fetchProjectPullRequestDiscussions:${projectId}`);
    return { kind: "threads", threads: [], nextCursor: null };
  };
  registry.fetchProjectPullRequestActivity = async (_env, projectId, _pr, kind) => {
    record(`fetchProjectPullRequestActivity:${projectId}:${kind}`);
    return {
      number: SAMPLE_PR.number,
      headBranch: SAMPLE_PR.headBranch,
      kind,
      entries: [],
    };
  };
  registry.fetchProjectPullRequestDiff = async (_env, projectId) => {
    record(`fetchProjectPullRequestDiff:${projectId}`);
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
  registry.readProjectIssue = async (_env, projectId, number) => {
    record(`readProjectIssue:${projectId}:${number}`);
    if (projectId === SCRATCH_PROJECT_ID) {
      throw new Error("Topic scratch projects cannot be accessed directly via project endpoints.");
    }
    return SAMPLE_ISSUE;
  };

  const setUnbound = () => {
    recorded.set([]);
    isBound.set(false);
    store.topics.set([
      {
        ...BOUND_TOPIC,
        projects: [],
        revision: BOUND_TOPIC.revision + 1,
      },
    ]);
  };

  const setBound = () => {
    recorded.set([]);
    isBound.set(true);
    store.projects.set(PROJECTS);
    store.topics.set([BOUND_TOPIC]);
  };

  return (
    <View class="h-full w-full flex-col bg-background">
      <View class="flex-row flex-wrap gap-2 border-b border-border p-1">
        <View role="button" focusable testID="tab-pr" onPress={() => activeTab.set("pr")}>
          <Text class="text-xs">PR</Text>
        </View>
        <View
          role="button"
          focusable
          testID="tab-pr-direct"
          onPress={() => {
            recorded.set([]);
            activeTab.set("pr-direct");
          }}
        >
          <Text class="text-xs">PR Direct</Text>
        </View>
        <View
          role="button"
          focusable
          testID="tab-pr-delayed-topic"
          onPress={() => {
            recorded.set([]);
            hasSeededPr.set(true);
            store.topics.set([]);
            store.projects.set(PROJECTS);
            activeTab.set("pr-delayed-topic");
          }}
        >
          <Text class="text-xs">PR Delayed</Text>
        </View>
        <View role="button" focusable testID="tab-issue" onPress={() => activeTab.set("issue")}>
          <Text class="text-xs">Issue</Text>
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
        <View role="button" focusable testID="set-bound" onPress={setBound}>
          <Text class="text-xs">Bind</Text>
        </View>
        <View role="button" focusable testID="set-unbound" onPress={setUnbound}>
          <Text class="text-xs">Unbind</Text>
        </View>
        <Text testID="overview-clicks" class="text-[10px]">
          {() => String(overviewClicks())}
        </Text>
        <Text testID="opened-issues" class="text-[10px]">
          {() => openedIssues().join("|") || "NONE"}
        </Text>
        <Text testID="recorded-calls" class="text-[10px]">
          {() => recorded().join("|") || "NONE"}
        </Text>
      </View>

      <View class="flex-1 min-h-0 flex-col">
        <If when={activeTab() === "pr"}>
          <PullRequestPanel
            registry={registry}
            targetPullRequest={{ reference: "#198", nonce: 1 }}
            onOpenTopicOverview={() => overviewClicks.update((n) => n + 1)}
          />
        </If>
        <If when={activeTab() === "pr-direct"}>
          <PullRequestPanel
            registry={registry}
            targetPullRequest={null}
            onOpenTopicOverview={() => overviewClicks.update((n) => n + 1)}
          />
        </If>
        <If when={activeTab() === "pr-delayed-topic"}>
          <PullRequestPanel
            registry={registry}
            targetPullRequest={null}
            onOpenTopicOverview={() => overviewClicks.update((n) => n + 1)}
          />
        </If>
        <If when={activeTab() === "issue"}>
          <IssueDetailPanel
            registry={registry}
            targetIssue={{ number: 196, nonce: 1 }}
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
