import { mount, signal, Text, View } from "nsh";

import type {
  CommandReceipt,
  EnvironmentId,
  PendingAttentionItem,
  ProjectId,
  RuntimeRequest,
  ThreadDetail,
  ThreadId,
  ThreadShell,
  TopicShell,
} from "../contracts";
import { EnvironmentStore } from "../runtime/environmentStore";
import { ClientRegistry } from "../runtime/registry";
import { Workspace } from "./Workspace";

const ENV_ID = "env-attention" as EnvironmentId;
const PROJECT_ID = "proj-user" as ProjectId;
const SCRATCH_ID = "proj-scratch" as ProjectId;
const LEAD_ID = "th-lead" as ThreadId;
const AT = "2026-12-28T00:00:00Z";

const TOPIC = {
  id: "topic-1",
  slug: "attention",
  title: "Attention Topic",
  briefMd: "",
  briefRevision: 1,
  leadThreadId: LEAD_ID,
  scratchProjectId: SCRATCH_ID,
  leadMode: "read_only",
  strictEnforcement: false,
  workerRuntimeCeiling: "full-access",
  automationPaused: false,
  maxAutoTurnsPerHumanTurn: 15,
  status: "active",
  revision: 1,
  projects: [],
  createdAt: AT,
  updatedAt: AT,
} satisfies TopicShell;

function thread(id: string, title: string, projectId: ProjectId, worker: boolean): ThreadShell {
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
    workspace: { mode: "shared", backend: "git-worktree", rootPath: "/tmp/w", branch: "main" },
    lineage: {
      parentThreadId: worker ? LEAD_ID : null,
      relationshipToParent: worker ? "subagent" : null,
      rootThreadId: worker ? LEAD_ID : id,
    },
    ...(worker ? { attachedTopicId: TOPIC.id } : {}),
    createdAt: AT,
    updatedAt: AT,
    archivedAt: null,
  };
}

const THREADS = [
  thread(LEAD_ID, "Lead", SCRATCH_ID, false),
  thread("th-w1", "Worker One", PROJECT_ID, true),
  thread("th-w2", "Worker Two", PROJECT_ID, true),
];

// Request ids in creation order: a and c belong to Worker One, b and d to Worker Two.
const OWNERS: Record<string, string> = { a: "th-w1", b: "th-w2", c: "th-w1", d: "th-w2" };

function attention(id: string): PendingAttentionItem {
  return {
    threadId: OWNERS[id]!,
    topicId: TOPIC.id,
    requestKind: "command",
    requestId: id,
    title: `request ${id}`,
    createdAt: `2026-12-28T00:00:0${"abcd".indexOf(id)}Z`,
  };
}

function request(id: string): RuntimeRequest {
  return {
    id,
    threadId: OWNERS[id]!,
    runId: null,
    kind: "command",
    status: "pending",
    prompt: `run ${id}`,
    createdAt: AT,
    resolvedAt: null,
  };
}

export default function AttentionNoticeFixture() {
  const store = new EnvironmentStore(ENV_ID);
  const registry = new ClientRegistry();
  const inner = registry as unknown as {
    connections: Map<EnvironmentId, unknown>;
    environments: { set(value: unknown[]): void };
    initialized: { set(value: boolean): void };
  };
  const internals = store as unknown as {
    threadDetails: Map<ThreadId, ThreadDetail>;
    detailsRevision: { update(next: (revision: number) => number): void };
  };
  const saved = {
    environmentId: ENV_ID,
    displayName: "Test Host",
    host: "127.0.0.1",
    // Discard port: nothing here may reach a real server.
    port: 9,
    scheme: "http",
    sessionId: "session",
    token: "token",
    maxRuntimeMode: "full-access",
    scopes: ["orchestration:read", "orchestration:operate"],
    expiresAt: "2027-12-28T00:00:00Z",
    lastConnectedAt: null,
  };

  store.connectionState.set("connected");
  store.shellHydrated.set(true);
  store.projects.set(
    [SCRATCH_ID, PROJECT_ID].map((id) => ({
      id,
      title: id,
      workspaceRoot: "/tmp/w",
      projectKind: id === SCRATCH_ID ? ("topic_scratch" as const) : ("user" as const),
      defaultModelSelection: null,
      archivedAt: null,
      createdAt: AT,
      updatedAt: AT,
    })),
  );
  store.threads.set(THREADS);
  store.topics.set([TOPIC]);

  /** Replaces the pending requests, as another device resolving or a Worker asking would. */
  const pending = signal("");
  function setPending(ids: string): void {
    for (const entry of THREADS) {
      internals.threadDetails.set(entry.id, {
        thread: entry,
        runs: [],
        items: [],
        pendingRequests: [...ids].filter((id) => OWNERS[id] === entry.id).map(request),
        delegatedTasks: [],
        checkpoints: [],
        seq: 1,
      });
    }
    internals.detailsRevision.update((revision) => revision + 1);
    store.pendingAttention.set([...ids].map(attention));
    pending.set(ids);
  }

  inner.environments.set([saved]);
  // The server answers only when a test says so, to order it against projection updates.
  let answer: ((receipt: CommandReceipt) => void) | null = null;
  const sent = signal(0);
  const settle = (status: "accepted" | "rejected") => {
    answer?.({
      commandId: "command",
      aggregateKind: "thread",
      aggregateId: "thread",
      commandType: "runtimeRequestRespond",
      acceptedAt: AT,
      resultSequence: 1,
      status,
      ...(status === "rejected" ? { error: "Request is already resolved" } : {}),
    });
    answer = null;
  };
  inner.connections.set(ENV_ID, {
    environmentId: ENV_ID,
    saved,
    store,
    supervisor: new Proxy(
      {
        dispatchCommand: () =>
          new Promise<CommandReceipt>((resolve) => {
            answer = resolve;
            sent.update((count) => count + 1);
          }),
      },
      { get: (target, key) => Reflect.get(target, key) ?? (() => undefined) },
    ),
  });
  inner.initialized.set(true);
  // The seeded registry stands in for persisted environments.
  registry.init = async () => undefined;
  registry.selectEnvironmentProjectThread(ENV_ID, SCRATCH_ID, LEAD_ID);
  void registry.setDraft(ENV_ID, LEAD_ID, "lead draft");
  void registry.setDraft(ENV_ID, "th-w1", "worker draft");

  const control = (testID: string, onPress: () => void) => (
    <View role="button" focusable testID={testID} onPress={onPress} class="px-1">
      <Text class="text-xs">{testID}</Text>
    </View>
  );
  const storage = new Map<string, string>();

  return (
    <View class="h-full w-full flex-col bg-background">
      <View class="flex-row flex-wrap items-center gap-1">
        {["", "a", "b", "c", "d", "ab", "ac", "bd"].map((ids) =>
          control(`pending-${ids || "none"}`, () => setPending(ids)),
        )}
        {control("open-lead", () =>
          registry.selectEnvironmentProjectThread(ENV_ID, SCRATCH_ID, LEAD_ID),
        )}
        {control("open-w1", () =>
          registry.selectEnvironmentProjectThread(ENV_ID, PROJECT_ID, "th-w1"),
        )}
        {control("accept", () => settle("accepted"))}
        {control("reject", () => settle("rejected"))}
        <Text testID="sent" class="text-xs">
          {() => String(sent())}
        </Text>
        {control("go-offline", () => store.connectionState.set("reconnecting"))}
        {control("go-online", () => store.connectionState.set("connected"))}
        <Text testID="active-thread" class="text-xs">
          {() => registry.activeThreadId() ?? "none"}
        </Text>
      </View>
      <View class="flex-1 min-h-0">
        <Workspace
          registry={registry}
          storage={{
            getItem: (key) => storage.get(key) ?? null,
            setItem: (key, value) => void storage.set(key, value),
            removeItem: (key) => void storage.delete(key),
          }}
        />
      </View>
    </View>
  );
}

mount(AttentionNoticeFixture);
