import { mount, signal, Text, View } from "nsh";
import { Toaster } from "nsh-shadcn";

import type {
  EnvironmentId,
  GlobalPullRequestEntry,
  GlobalPullRequestListResponse,
  ProjectId,
  ProjectShell,
  ThreadId,
} from "../contracts";
import { EnvironmentStore } from "../runtime/environmentStore";
import { ClientRegistry } from "../runtime/registry";
import { PullRequestsPage } from "./PullRequestsPage";

const ENV_ID = "env-pr-page-test" as EnvironmentId;
const PROJECT_ID = "proj-cgear" as ProjectId;

const PROJECTS: ProjectShell[] = [
  {
    id: PROJECT_ID,
    title: "cgear",
    workspaceRoot: "/repo/cgear",
    projectKind: "user",
    defaultModelSelection: null,
    archivedAt: null,
    createdAt: "2026-12-26T10:00:00Z",
    updatedAt: "2026-12-26T10:00:00Z",
  },
];

const LONG_TITLE =
  "feat(ui): redesign TopicOverviewPage with 4-tab IA, Quick Controls, and Master-Detail Markdown Memory";
const LONG_HEAD_BRANCH = "feat/redesign-topic-overview-tabs-with-very-long-descriptive-branch-name";
const LONG_BASE_BRANCH = "main";

const PULL_REQUESTS: GlobalPullRequestEntry[] = [
  {
    projectId: PROJECT_ID,
    projectTitle: "cgear",
    forge: "github",
    host: "github.com",
    repository: "mimiqdev/cgear",
    number: 248,
    title: LONG_TITLE,
    url: "https://github.com/mimiqdev/cgear/pull/248",
    state: "open",
    headBranch: LONG_HEAD_BRANCH,
    baseBranch: LONG_BASE_BRANCH,
    reviewState: "review_required",
    ciStatus: "passing",
    checksPassed: 4,
    checksFailed: 0,
    checksPending: 0,
    author: "mrtoniliu",
    updatedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    additions: 412,
    deletions: 128,
    changedFiles: 9,
    linkedThreads: [],
  },
  {
    projectId: PROJECT_ID,
    projectTitle: "cgear",
    forge: "github",
    host: "github.com",
    repository: "mimiqdev/cgear",
    number: 249,
    title: "fix(ui): compact row",
    url: "https://github.com/mimiqdev/cgear/pull/249",
    state: "open",
    headBranch: "fix/compact-row",
    baseBranch: "main",
    reviewState: "approved",
    ciStatus: "passing",
    checksPassed: 3,
    checksFailed: 0,
    checksPending: 0,
    author: "mrtoniliu",
    updatedAt: new Date(Date.now() - 12 * 60_000).toISOString(),
    additions: 12,
    deletions: 4,
    changedFiles: 1,
    linkedThreads: [],
  },
];

export default function PullRequestsPageFixture() {
  const events = signal<string[]>([]);
  const store = new EnvironmentStore(ENV_ID);
  store.connectionState.set("connected");
  store.projects.set(PROJECTS);
  store.providers.set([]);
  store.peerLinks.set([]);
  store.pendingAttention.set([]);
  store.threads.set([]);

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
  regAny.activeProjectId.set(PROJECT_ID);

  registry.listGlobalPullRequests = async (): Promise<GlobalPullRequestListResponse> => ({
    pullRequests: PULL_REQUESTS,
    errors: [],
    truncated: false,
  });

  return (
    <View class="flex-1 bg-background text-foreground">
      <PullRequestsPage
        registry={registry}
        onOpenThread={(_env, _proj, threadId) => {
          events.update((prev) => [...prev, `open:${threadId}`]);
        }}
      />
      <Text testID="pr-page-events" class="hidden">
        {events().join(",")}
      </Text>
      <Toaster />
    </View>
  );
}

mount(PullRequestsPageFixture);
