import { computed, mount, signal, Storage, Text, View } from "nsh";
import { Button } from "nsh/base";

import type {
  CheckpointRecord,
  EnvironmentDescriptor,
  ProjectShell,
  RunRecord,
  ThreadDetail,
  ThreadHandoffStatus,
  ThreadShell,
  ThreadStatus,
} from "../contracts";
import { ClientRegistry, RpcHttpError } from "../runtime";
import { ChangesTab } from "./ChangesTab";

const envA: EnvironmentDescriptor = {
  environmentId: "env-a",
  name: "Host A",
  version: "0.1.0",
  protocolVersion: 1,
  listenAddr: "127.0.0.1:7321",
  requiresPairing: true,
  providers: [],
};

const envB: EnvironmentDescriptor = {
  environmentId: "env-b",
  name: "Host B",
  version: "0.1.0",
  protocolVersion: 1,
  listenAddr: "127.0.0.1:7322",
  requiresPairing: true,
  providers: [],
};

const projectA: ProjectShell = {
  id: "proj-a",
  title: "Project A",
  workspaceRoot: "/tmp/proj-a",
  defaultModelSelection: null,
  createdAt: "2026-12-23T00:00:00Z",
  updatedAt: "2026-12-23T00:00:00Z",
  archivedAt: null,
};

const projectB: ProjectShell = {
  id: "proj-b",
  title: "Project B",
  workspaceRoot: "/tmp/proj-b",
  defaultModelSelection: null,
  createdAt: "2026-12-23T00:00:00Z",
  updatedAt: "2026-12-23T00:00:00Z",
  archivedAt: null,
};

function makeThread(
  id: string,
  projectId: string,
  overrides: Partial<ThreadShell> = {},
): ThreadShell {
  return {
    id,
    projectId,
    title: `Thread ${id}`,
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-5" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    status: "idle",
    activeRunId: null,
    latestRunId: "run-2",
    activeProviderThreadId: "codex-thread-1",
    pendingRequestCount: 0,
    itemCount: 2,
    lastError: null,
    latestMessagePreview: "checkpoint fixture",
    createdAt: "2026-12-23T00:00:00Z",
    updatedAt: "2026-12-23T00:01:00Z",
    archivedAt: null,
    ...overrides,
  };
}

function makeHandoff(threadId: string, status: ThreadHandoffStatus) {
  return {
    id: `ho-${threadId}`,
    threadId,
    mode: "with-workspace" as const,
    status,
    sourceEnvironmentId: "env-a",
    targetEnvironmentId: "env-b",
    targetProjectId: "proj-b",
    createdAt: "2026-12-23T00:00:30Z",
    updatedAt: "2026-12-23T00:01:00Z",
  };
}

function makeRun(threadId: string, status: RunRecord["status"]): RunRecord {
  return {
    id: `run-${status}`,
    threadId,
    ordinal: 3,
    status,
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-5" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "client",
    requestedAt: "2026-12-23T00:02:00Z",
    startedAt: status === "running" ? "2026-12-23T00:02:01Z" : null,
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

function makeCheckpoint(
  id: string,
  threadId: string,
  runId: string,
  status: CheckpointRecord["status"] = "captured",
  error?: string,
): CheckpointRecord {
  return {
    id,
    threadId,
    runId,
    gitRef: `refs/cgear/checkpoints/${threadId}/${runId}`,
    status,
    ...(error !== undefined ? { error } : {}),
    createdAt: "2026-12-23T00:01:00Z",
  };
}

interface PendingDeferred {
  resolve: () => void;
  reject: (error: Error) => void;
}

function CheckpointRollbackFixture() {
  const registry = new ClientRegistry();
  const ready = signal(false);
  const envAId = signal<string | null>(null);
  const envBId = signal<string | null>(null);
  const logLines = signal<string[]>([]);
  const holdMode = signal(false);
  let deferredQueue: PendingDeferred[] = [];
  const rollbackCalls = signal(0);
  const refreshCountB = signal(0);

  const origFetchCheckpoints = registry.fetchCheckpoints.bind(registry);
  registry.fetchCheckpoints = async (envId, tid) => {
    if (tid === "t-b" || envId === envBId()) {
      refreshCountB.update((n) => n + 1);
    }
    return origFetchCheckpoints(envId, tid);
  };

  const origRollback = registry.rollbackCheckpoint.bind(registry);
  registry.rollbackCheckpoint = async (envId, tid, runId) => {
    const next = rollbackCalls() + 1;
    rollbackCalls.set(next);
    logLines.update((list) => [...list, `call:${next}:${envId}:${tid}:${runId}`]);
    if (holdMode()) {
      await new Promise<void>((resolve, reject) => {
        deferredQueue.push({ resolve, reject });
      });
      return { ok: true };
    }
    return origRollback(envId, tid, runId);
  };

  const activeInfo = computed(() => {
    const env = registry.activeEnvironmentId() ?? "none";
    const tid = registry.activeThreadId() ?? "none";
    return `${ready() ? "ready" : "idle"}:${env}:${tid}:calls=${rollbackCalls()}:bref=${refreshCountB()}`;
  });

  const setup = async () => {
    await Storage.clear();
    const savedA = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7321,
      useTls: false,
      code: "pair-a",
      deviceLabel: "Fixture A",
    });
    const savedB = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7322,
      useTls: false,
      code: "pair-b",
      deviceLabel: "Fixture B",
    });
    envAId.set(savedA.environmentId);
    envBId.set(savedB.environmentId);

    const storeA = registry.getStore(savedA.environmentId)!;
    const threadsA: ThreadShell[] = [
      makeThread("t-idle", "proj-a"),
      makeThread("t-b", "proj-a"),
      makeThread("t-running", "proj-a", { status: "running", activeRunId: "run-live" }),
      makeThread("t-queued", "proj-a"),
      makeThread("t-waiting", "proj-a", { status: "waiting_approval", pendingRequestCount: 1 }),
      makeThread("t-archived", "proj-a", { archivedAt: "2026-12-23T00:02:00Z" }),
      makeThread("t-offered", "proj-a", { handoff: makeHandoff("t-offered", "offered") }),
      makeThread("t-transferring", "proj-a", {
        handoff: makeHandoff("t-transferring", "transferring"),
      }),
      makeThread("t-released", "proj-a", { handoff: makeHandoff("t-released", "released") }),
      makeThread("t-adopted", "proj-a", { handoff: makeHandoff("t-adopted", "adopted") }),
    ];
    storeA.applyShellMessage({
      type: "snapshot",
      seq: 10,
      projects: [projectA],
      threads: threadsA,
    });
    for (const thread of threadsA) {
      storeA.applyThreadMessage(thread.id, {
        type: "snapshot",
        seq: 2,
        detail: makeDetail(
          thread,
          thread.id === "t-queued" ? [makeRun("t-queued", "queued")] : [],
        ),
      });
    }

    const storeB = registry.getStore(savedB.environmentId)!;
    const threadEnvB = makeThread("t-env-b", "proj-b");
    storeB.applyShellMessage({
      type: "snapshot",
      seq: 5,
      projects: [projectB],
      threads: [threadEnvB],
    });
    storeB.applyThreadMessage(threadEnvB.id, {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(threadEnvB),
    });

    registry.selectEnvironmentProjectThread(savedA.environmentId, "proj-a", "t-idle");
    ready.set(true);
  };

  const selectThreadA = (tid: string) => {
    const eid = envAId();
    if (eid === null) return;
    registry.selectEnvironmentProjectThread(eid, "proj-a", tid);
  };

  const selectEnvB = () => {
    const eid = envBId();
    if (eid === null) return;
    registry.selectEnvironmentProjectThread(eid, "proj-b", "t-env-b");
  };

  const mutateIdleThread = (status: ThreadStatus, archivedAt: string | null) => {
    const eid = envAId();
    if (eid === null) return;
    const storeA = registry.getStore(eid)!;
    const updated = makeThread("t-idle", "proj-a", {
      status,
      activeRunId: status === "running" ? "run-live" : null,
      archivedAt,
    });
    storeA.applyThreadMessage("t-idle", {
      type: "snapshot",
      seq: 3,
      detail: makeDetail(updated),
    });
  };

  const resolveFirst = () => {
    const next = deferredQueue.shift();
    if (next !== undefined) {
      logLines.update((list) => [...list, "settled:resolve"]);
      next.resolve();
    }
  };

  const rejectFirst = (status: number, message: string) => {
    const next = deferredQueue.shift();
    if (next !== undefined) {
      logLines.update((list) => [...list, "settled:reject"]);
      next.reject(
        new RpcHttpError(status, message, {
          code: "checkpoint_rollback_failed",
          message,
          retryable: false,
        }),
      );
    }
  };

  const scheduleSwitch = (ms: number, fn: () => void) => {
    setTimeout(fn, ms);
  };

  return (
    <View class="flex-1 bg-background p-2 gap-2" style={{ height: 780 }}>
      <View class="flex-row flex-wrap items-center gap-1">
        <Button testID="fix-setup" onPress={() => void setup()}>
          <Text class="text-xs">Setup</Text>
        </Button>
        <Button testID="fix-t-idle" onPress={() => selectThreadA("t-idle")}>
          <Text class="text-xs">Idle</Text>
        </Button>
        <Button testID="fix-t-b" onPress={() => selectThreadA("t-b")}>
          <Text class="text-xs">ThreadB</Text>
        </Button>
        <Button testID="fix-t-running" onPress={() => selectThreadA("t-running")}>
          <Text class="text-xs">Running</Text>
        </Button>
        <Button testID="fix-t-queued" onPress={() => selectThreadA("t-queued")}>
          <Text class="text-xs">Queued</Text>
        </Button>
        <Button testID="fix-t-waiting" onPress={() => selectThreadA("t-waiting")}>
          <Text class="text-xs">Waiting</Text>
        </Button>
        <Button testID="fix-t-archived" onPress={() => selectThreadA("t-archived")}>
          <Text class="text-xs">Archived</Text>
        </Button>
        <Button testID="fix-t-offered" onPress={() => selectThreadA("t-offered")}>
          <Text class="text-xs">Offered</Text>
        </Button>
        <Button testID="fix-t-transferring" onPress={() => selectThreadA("t-transferring")}>
          <Text class="text-xs">Transferring</Text>
        </Button>
        <Button testID="fix-t-released" onPress={() => selectThreadA("t-released")}>
          <Text class="text-xs">Released</Text>
        </Button>
        <Button testID="fix-t-adopted" onPress={() => selectThreadA("t-adopted")}>
          <Text class="text-xs">Adopted</Text>
        </Button>
        <Button testID="fix-env-b" onPress={selectEnvB}>
          <Text class="text-xs">EnvB</Text>
        </Button>
        <Button testID="fix-hold-on" onPress={() => holdMode.set(true)}>
          <Text class="text-xs">HoldOn</Text>
        </Button>
        <Button testID="fix-hold-off" onPress={() => holdMode.set(false)}>
          <Text class="text-xs">HoldOff</Text>
        </Button>
        <Button testID="fix-resolve" onPress={resolveFirst}>
          <Text class="text-xs">Resolve</Text>
        </Button>
        <Button testID="fix-reject-409" onPress={() => rejectFirst(409, "late conflict")}>
          <Text class="text-xs">Reject409</Text>
        </Button>
        <Button
          testID="fix-sched-t-b"
          onPress={() => scheduleSwitch(120, () => selectThreadA("t-b"))}
        >
          <Text class="text-xs">SchedB</Text>
        </Button>
        <Button
          testID="fix-sched-env-b"
          onPress={() => scheduleSwitch(120, () => selectEnvB())}
        >
          <Text class="text-xs">SchedEnvB</Text>
        </Button>
        <Button
          testID="fix-sched-busy"
          onPress={() => scheduleSwitch(120, () => mutateIdleThread("running", null))}
        >
          <Text class="text-xs">SchedBusy</Text>
        </Button>
        <Button
          testID="fix-sched-t-b-and-reject"
          onPress={() => {
            scheduleSwitch(120, () => selectThreadA("t-b"));
            scheduleSwitch(260, () => rejectFirst(409, "late conflict"));
          }}
        >
          <Text class="text-xs">SchedBReject</Text>
        </Button>
        <Button
          testID="fix-sched-env-b-and-resolve"
          onPress={() => {
            scheduleSwitch(120, () => selectEnvB());
            scheduleSwitch(260, () => resolveFirst());
          }}
        >
          <Text class="text-xs">SchedEnvBResolve</Text>
        </Button>
      </View>

      <View class="flex-row items-center gap-2">
        <Text testID="fix-state" class="text-xs font-mono text-muted-foreground">
          {activeInfo()}
        </Text>
        <Text testID="fix-log" class="text-xs font-mono text-muted-foreground">
          {logLines().join("|")}
        </Text>
      </View>

      <View class="flex-1 min-h-0 border border-border rounded-md">
        <ChangesTab registry={registry} />
      </View>
    </View>
  );
}

mount(CheckpointRollbackFixture);
