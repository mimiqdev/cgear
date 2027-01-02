import { mount, signal, Text, View } from "nsh";
import { Toaster } from "nsh-shadcn";

import type {
  EnvironmentId,
  ProjectId,
  ProjectShell,
  ThreadId,
  ThreadShell,
  TopicShell,
} from "../contracts";
import { EnvironmentStore } from "../runtime/environmentStore";
import { ClientRegistry } from "../runtime/registry";
import { Sidebar } from "./Sidebar";

const ENV_ID = "env-hydration-test" as EnvironmentId;
const SCRATCH_ID = "proj-scratch-1" as ProjectId;
const PROJ_ID = "proj-cgear-1" as ProjectId;
const MULTI_SCRATCH_ID = "proj-scratch-2" as ProjectId;
const PROJ_B_ID = "proj-cgear-2" as ProjectId;
const LEAD_ID = "thread-lead-1" as ThreadId;
const MULTI_LEAD_ID = "thread-lead-2" as ThreadId;
const WORKER_ID = "thread-worker-1" as ThreadId;
const COMPLETED_WORKER_ID = "thread-completed-1" as ThreadId;
const NORMAL_ID = "thread-normal-1" as ThreadId;

const store = new EnvironmentStore(ENV_ID);
store.connectionState.set("connected");

const registry = new ClientRegistry();
const saved = {
  environmentId: ENV_ID,
  displayName: "Studio Host",
  host: "127.0.0.1",
  port: 7319,
  tls: false,
  sessionId: "sess-1",
  maxRuntimeMode: "full-access" as const,
  scopes: ["orchestration:read", "orchestration:operate"] as const,
};
const dispatchedCommands = signal<Record<string, unknown>[]>([]);
const fakeSupervisor = {
  subscribeThread() {},
  unsubscribeThread() {},
  start() {},
  stop() {
    return Promise.resolve();
  },
  refreshShell() {
    return Promise.resolve();
  },
  dispatchCommand(command: Record<string, unknown>) {
    dispatchedCommands.update((prev) => [...prev, command]);
    if (command.type === "topicUpdate") {
      const topicId = command.topicId;
      store.topics.set(
        store.topics().map((t) => {
          if (t.id !== topicId) return t;
          const nextPaused =
            typeof command.automationPaused === "boolean"
              ? command.automationPaused
              : t.automationPaused;
          return {
            ...t,
            automationPaused: nextPaused,
            automationPausedAt: nextPaused ? "2026-12-27T18:35:00Z" : null,
            revision: t.revision + 1,
          };
        }),
      );
    }
    if (command.type === "threadArchive") {
      const threadId = command.threadId;
      store.threads.set(
        store.threads().map((t) =>
          t.id === threadId ? { ...t, archivedAt: "2026-12-31T08:00:00Z" } : t,
        ),
      );
    }
    if (command.type === "threadUnarchive") {
      const threadId = command.threadId;
      store.threads.set(
        store.threads().map((t) =>
          t.id === threadId ? { ...t, archivedAt: null } : t,
        ),
      );
    }
    return Promise.resolve({ status: "accepted", commandId: "cmd-1", seq: 101 });
  },
  snapshotSubscriptions() {
    return {};
  },
};

(registry as unknown as { connections: Map<string, unknown> }).connections.set(ENV_ID, {
  environmentId: ENV_ID,
  saved,
  store,
  supervisor: fakeSupervisor,
});
(registry as unknown as { refreshConnectionSignals: () => void }).refreshConnectionSignals();
registry.environments.set([saved as unknown as ReturnType<ClientRegistry["environments"]>[number]]);
registry.activeEnvironmentId.set(ENV_ID);

setTimeout(() => {
  const scratchProject: ProjectShell = {
    id: SCRATCH_ID,
    title: "scratch",
    workspaceRoot: "/tmp/scratch",
    defaultModelSelection: null,
    archivedAt: null,
    createdAt: "2026-12-27T16:05:07Z",
    updatedAt: "2026-12-27T16:05:07Z",
  };
  const userProject: ProjectShell = {
    id: PROJ_ID,
    title: "cgear",
    workspaceRoot: "/workspace/cgear",
    defaultModelSelection: null,
    archivedAt: null,
    createdAt: "2026-12-23T00:00:00Z",
    updatedAt: "2026-12-27T18:00:00Z",
  };
  const makeThread = (
    id: ThreadId,
    projectId: ProjectId,
    title: string,
    parentThreadId: ThreadId | null,
  ): ThreadShell => ({
    id,
    projectId,
    title,
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "antigravity",
    modelSelection: { instanceId: "antigravity", model: "gemini-4-neon" },
    runtimeMode: "full-access",
    interactionMode: "default",
    lineage: {
      parentThreadId,
      relationshipToParent: parentThreadId ? "subagent" : null,
      rootThreadId: parentThreadId ?? id,
    },
    status: id === WORKER_ID ? "running" : "idle",
    activeRunId: null,
    latestRunId: null,
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount: 1,
    lastError: null,
    latestMessagePreview: null,
    createdAt: "2026-12-27T16:05:07Z",
    updatedAt: "2026-12-27T18:30:00Z",
    archivedAt: null,
    sessionEpoch: 1,
    contextPolicy: "normal",
  });
  const topic: TopicShell = {
    id: "topic-1",
    slug: "cgear-ui-polish",
    title: "C-Gear UI & UX Polish",
    briefMd: "Polish UI",
    briefRevision: 1,
    leadThreadId: LEAD_ID,
    leadMode: "read_only",
    strictEnforcement: false,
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
        projectId: PROJ_ID,
        isPrimary: true,
        note: "",
        addedAt: "2026-12-27T16:05:07Z",
      },
    ],
    createdAt: "2026-12-27T16:05:07Z",
    updatedAt: "2026-12-27T18:30:00Z",
  };
  const multiProjectTopic: TopicShell = {
    ...topic,
    id: "topic-2",
    slug: "cross-repo",
    title: "Cross-repo Topic",
    leadThreadId: MULTI_LEAD_ID,
    projects: [PROJ_ID, PROJ_B_ID].map((projectId, index) => ({
      topicId: "topic-2",
      projectId,
      isPrimary: index === 0,
      note: "",
      addedAt: "2026-12-27T16:05:07Z",
    })),
  };
  store.applyShellMessage({
    type: "snapshot",
    seq: 100,
    projects: [
      scratchProject,
      { ...scratchProject, id: MULTI_SCRATCH_ID },
      userProject,
      { ...userProject, id: PROJ_B_ID, title: "Second repo" },
    ],
    threads: [
      makeThread(LEAD_ID, SCRATCH_ID, "C-Gear UI & UX Polish — Lead", null),
      makeThread(MULTI_LEAD_ID, MULTI_SCRATCH_ID, "Cross-repo Topic — Lead", null),
      makeThread(WORKER_ID, PROJ_ID, "Implement Issue #139", LEAD_ID),
      makeThread(COMPLETED_WORKER_ID, PROJ_ID, "Completed task", LEAD_ID),
      makeThread(NORMAL_ID, PROJ_ID, "Normal thread", null),
    ],
    topics: [topic, multiProjectTopic],
    pendingAttention: [],
  });
}, 80);

const activePage = signal("chat");

mount(() => (
  <View class="h-full w-full flex-row">
    <View style={{ width: 280 }} class="h-full flex-col">
      <Sidebar
        registry={registry}
        onOpenPairing={() => {}}
        onOpenSettings={() => {}}
        activePage={activePage as () => "home" | "chat" | "needs-you" | "all-topics" | "pull-requests" | "issues"}
        onOpenPage={(page) => activePage.set(page)}
      />
    </View>
    <View class="flex-col gap-2">
      {[1, 46].map((count) => (
        <View
          role="button"
          focusable
          testID={`set-archives-${count}`}
          onPress={() => {
            const active = store.threads().filter((thread) => thread.archivedAt === null);
            const normal = active.find((thread) => thread.id === NORMAL_ID)!;
            const archived = Array.from({ length: count }, (_, i) => ({
              ...normal,
              id: `archived-${String(i).padStart(2, "0")}` as ThreadId,
              title: `Archived thread ${i}`,
              archivedAt: "2026-12-31T08:00:00Z",
            }));
            store.threads.set([...active, ...archived]);
          }}
        >
          <Text>{count} archives</Text>
        </View>
      ))}
      <Text testID="active-page">{activePage()}</Text>
      <Text testID="active-thread">{registry.activeThreadId() ?? "none"}</Text>
      <Text testID="dispatched-commands">{() => JSON.stringify(dispatchedCommands())}</Text>
      <View
        role="button"
        focusable
        testID="open-normal-thread"
        onPress={() => {
          registry.navigate({
            page: "chat",
            environmentId: ENV_ID,
            projectId: PROJ_ID,
            threadId: NORMAL_ID,
          });
        }}
      >
        <Text>Open normal</Text>
      </View>
      <View
        role="button"
        focusable
        testID="open-completed-thread"
        onPress={() => {
          registry.navigate({
            page: "chat",
            environmentId: ENV_ID,
            projectId: PROJ_ID,
            threadId: COMPLETED_WORKER_ID,
          });
        }}
      >
        <Text>Open completed</Text>
      </View>
    </View>
    <Toaster />
  </View>
));
