import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";

import type {
  RunRecord,
  ThreadDetail,
  ThreadGoal,
  ThreadShell,
  ThreadStatus,
} from "../contracts";
import { ClientRegistry } from "../runtime";
import { ChatComposer } from "./ChatComposer";

function makeThreadShell(options: {
  id: string;
  title: string;
  status?: ThreadStatus;
  activeRunId?: string | null;
  pendingRequestCount?: number;
  archivedAt?: string | null;
  goal?: ThreadGoal;
}): ThreadShell {
  const now = "2026-12-23T00:00:00Z";
  return {
    id: options.id,
    projectId: "proj-1",
    title: options.title,
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default", options: [] },
    runtimeMode: "approval-required",
    interactionMode: "default",
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: options.id },
    status: options.status ?? "idle",
    activeRunId: options.activeRunId ?? null,
    latestRunId: options.activeRunId ?? null,
    activeProviderThreadId: null,
    pendingRequestCount: options.pendingRequestCount ?? 0,
    itemCount: 0,
    lastError: null,
    latestMessagePreview: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: options.archivedAt ?? null,
    ...(options.goal !== undefined ? { goal: options.goal } : {}),
  };
}

function makeRun(id: string, threadId: string, status: RunRecord["status"]): RunRecord {
  return {
    id,
    threadId,
    ordinal: 1,
    status,
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default", options: [] },
    runtimeMode: "approval-required",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "client",
    requestedAt: "2026-12-23T00:00:00Z",
    startedAt: status === "running" ? "2026-12-23T00:00:01Z" : null,
    completedAt: null,
    error: null,
  };
}

function makeDetail(thread: ThreadShell, runs: RunRecord[] = []): ThreadDetail {
  return {
    thread,
    runs,
    items: [],
    pendingRequests: [],
    delegatedTasks: [],
    checkpoints: [],
    seq: 2,
  };
}

export function ComposerCompletionFixture() {
  const registry = new ClientRegistry();
  const ready = signal(false);
  const status = signal("idle");
  const pendingQuote = signal<{ text: string; author: string } | null>(null);

  const seed = (
    targetEnv: string,
    threads: ThreadShell[],
    details: Record<string, ThreadDetail>,
  ) => {
    const store = registry.getStore(targetEnv);
    if (store === null || store === undefined) {
      status.set(`missing-store:${targetEnv}`);
      return;
    }
    store.applyShellMessage({
      type: "snapshot",
      seq: 2,
      projects: [
        {
          id: "proj-1",
          title: "demo",
          workspaceRoot: "/tmp/demo",
          defaultModelSelection: null,
          createdAt: "2026-12-23T00:00:00Z",
          updatedAt: "2026-12-23T00:00:00Z",
          archivedAt: null,
        },
      ],
      threads,
    });
    for (const thread of threads) {
      const detail = details[thread.id];
      if (detail !== undefined) {
        store.applyThreadMessage(thread.id, {
          type: "snapshot",
          seq: 2,
          detail,
        });
      }
    }
    registry.activeEnvironmentId.set(targetEnv);
    registry.activeThreadId.set(threads[0]?.id ?? null);
  };

  const init = async () => {
    const saved = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7351,
      useTls: false,
      code: "code-completion",
      deviceLabel: "Completion Fixture",
    });
    const tIdle = makeThreadShell({ id: "t-idle", title: "Idle" });
    const tActiveGoal = makeThreadShell({
      id: "t-goal-active",
      title: "Active Goal",
      goal: {
        objective: "Ship A28",
        status: "active",
        iterations: 2,
        updatedAt: "2026-12-23T00:00:00Z",
      },
    });
    const tPausedGoal = makeThreadShell({
      id: "t-goal-paused",
      title: "Paused Goal",
      goal: {
        objective: "Ship A28",
        status: "paused",
        iterations: 1,
        updatedAt: "2026-12-23T00:00:00Z",
      },
    });
    const tRunning = makeThreadShell({
      id: "t-running",
      title: "Running",
      status: "running",
      activeRunId: "run-1",
      goal: {
        objective: "Keep working",
        status: "active",
        iterations: 3,
        updatedAt: "2026-12-23T00:00:00Z",
      },
    });
    const tQueued = makeThreadShell({
      id: "t-queued",
      title: "Queued",
      status: "idle",
    });
    const tPendingReq = makeThreadShell({
      id: "t-pending-req",
      title: "Pending Req",
      pendingRequestCount: 1,
    });
    const tArchived = makeThreadShell({
      id: "t-archived",
      title: "Archived",
      archivedAt: "2026-12-23T00:00:00Z",
    });

    seed(
      saved.environmentId,
      [tIdle, tActiveGoal, tPausedGoal, tRunning, tQueued, tPendingReq, tArchived],
      {
        "t-idle": makeDetail(tIdle),
        "t-goal-active": makeDetail(tActiveGoal),
        "t-goal-paused": makeDetail(tPausedGoal),
        "t-running": makeDetail(tRunning, [makeRun("run-1", "t-running", "running")]),
        "t-queued": makeDetail(tQueued, [makeRun("q-1", "t-queued", "queued")]),
        "t-pending-req": makeDetail(tPendingReq),
        "t-archived": makeDetail(tArchived),
      },
    );
    ready.set(true);
    status.set(`ctx|${registry.activeThreadId()}`);
  };

  const selectThread = (threadId: string) => {
    registry.activeThreadId.set(threadId);
    status.set(`ctx|${threadId}`);
  };

  return (
    <View class="flex-1 bg-background p-4 gap-3">
      <View class="flex-row flex-wrap items-center gap-2">
        <Button testID="comp-init" onPress={() => void init()}>
          <Text>Init</Text>
        </Button>
        <Button testID="comp-go-idle" onPress={() => selectThread("t-idle")}>
          <Text>Idle</Text>
        </Button>
        <Button testID="comp-go-active-goal" onPress={() => selectThread("t-goal-active")}>
          <Text>Active goal</Text>
        </Button>
        <Button testID="comp-go-paused-goal" onPress={() => selectThread("t-goal-paused")}>
          <Text>Paused goal</Text>
        </Button>
        <Button testID="comp-go-running" onPress={() => selectThread("t-running")}>
          <Text>Running</Text>
        </Button>
        <Button testID="comp-go-queued" onPress={() => selectThread("t-queued")}>
          <Text>Queued</Text>
        </Button>
        <Button testID="comp-go-pending-req" onPress={() => selectThread("t-pending-req")}>
          <Text>Pending req</Text>
        </Button>
        <Button testID="comp-go-archived" onPress={() => selectThread("t-archived")}>
          <Text>Archived</Text>
        </Button>
        <Button
          testID="comp-toggle-quote"
          onPress={() =>
            pendingQuote.update((q) =>
              q === null ? { text: "quoted line", author: "Assistant" } : null,
            )
          }
        >
          <Text>Toggle quote</Text>
        </Button>
        <Text testID="comp-status">{status()}</Text>
      </View>

      <If when={ready()}>
        <ChatComposer
          registry={registry}
          embedded
          pendingQuote={pendingQuote()}
          onClearQuote={() => pendingQuote.set(null)}
        />
      </If>
    </View>
  );
}

mount(ComposerCompletionFixture);
