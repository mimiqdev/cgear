import { computed, mount, signal, Storage, Text, View } from "nsh";
import { Button } from "nsh/base";

import type {
  CommandReceipt,
  EnvironmentId,
  ProjectId,
  ProjectShell,
  ThreadDetail,
  ThreadId,
  ThreadShell,
} from "../contracts";
import { ClientRegistry } from "../runtime";
import { ChatComposer } from "./ChatComposer";

function makeProject(id: ProjectId, title: string, workspaceRoot: string): ProjectShell {
  return {
    id,
    title,
    workspaceRoot,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    archivedAt: null,
  };
}

function makeThread(
  id: ThreadId,
  projectId: ProjectId,
  title: string,
  status: "idle" | "running" = "idle",
): ThreadShell {
  return {
    id,
    projectId,
    title,
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    status,
    activeRunId: status === "running" ? `run-active-${id}` : null,
    latestRunId: status === "running" ? `run-active-${id}` : null,
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount: 0,
    lastError: null,
    latestMessagePreview: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    archivedAt: null,
  };
}

function makeDetail(thread: ThreadShell, withQueued = false): ThreadDetail {
  const runs: ThreadDetail["runs"] = [];
  const items: ThreadDetail["items"] = [];
  if (thread.status === "running" && thread.activeRunId !== null) {
    runs.push({
      id: thread.activeRunId,
      threadId: thread.id,
      ordinal: 1,
      status: "running",
      createdBy: "user",
      creationSource: "client",
      providerInstanceId: "pi",
      modelSelection: thread.modelSelection,
      runtimeMode: thread.runtimeMode,
      interactionMode: thread.interactionMode,
      requestedAt: "2026-01-01T00:00:00Z",
      startedAt: "2026-01-01T00:00:00Z",
      completedAt: null,
      error: null,
    });
  }
  if (withQueued) {
    runs.push({
      id: `q-${thread.id}`,
      threadId: thread.id,
      ordinal: 2,
      queueOrder: 1,
      status: "queued",
      createdBy: "user",
      creationSource: "client",
      providerInstanceId: "pi",
      modelSelection: thread.modelSelection,
      runtimeMode: thread.runtimeMode,
      interactionMode: thread.interactionMode,
      requestedAt: "2026-01-01T00:00:01Z",
      startedAt: null,
      completedAt: null,
      error: null,
    });
    items.push({
      id: `item-q-${thread.id}`,
      threadId: thread.id,
      runId: `q-${thread.id}`,
      createdBy: "user",
      creationSource: "client",
      type: "user_message",
      text: `queued-in-${thread.id}`,
      createdAt: "2026-01-01T00:00:01Z",
    });
  }
  return {
    thread,
    runs,
    items,
    pendingRequests: [],
    delegatedTasks: [],
    checkpoints: [],
    seq: 2,
  };
}

interface PendingDispatch {
  resolve: (receipt: CommandReceipt) => void;
  reject: (err: Error) => void;
  command: Record<string, unknown>;
  envId: EnvironmentId;
}

function ComposerIsolationFixture() {
  const registry = new ClientRegistry();
  const ready = signal(false);
  const pendingMode = signal(false);
  let pending: PendingDispatch | null = null;
  const dispatched = signal<string[]>([]);
  const focusEvents = signal<string[]>([]);

  const origDispatch = registry.dispatchCommand.bind(registry);
  registry.dispatchCommand = async (envId, command) => {
    const cmdRecord = command as unknown as Record<string, unknown>;
    dispatched.update((list) => [
      ...list,
      `${envId}|${String(cmdRecord.threadId ?? "")}|${String(cmdRecord.text ?? "")}`,
    ]);
    if (pendingMode()) {
      return new Promise<CommandReceipt>((resolve, reject) => {
        pending = { resolve, reject, command: cmdRecord, envId };
      });
    }
    return origDispatch(envId, command);
  };

  const seedEnvironmentStores = (
    envAlphaId: EnvironmentId,
    envBetaId: EnvironmentId,
    envColonId: EnvironmentId,
    envColonAltId: EnvironmentId,
  ) => {
    // Two different environments with identical project title "app" AND identical threadId "t-shared".
    // Plus two projects in envAlpha both titled "app" (different projectIds and threadIds).
    const projA1 = makeProject("proj-a1", "app", "/tmp/alpha/app-1");
    const projA2 = makeProject("proj-a2", "app", "/tmp/alpha/app-2");
    const tAShared = makeThread("t-shared", "proj-a1", "Shared ID Alpha", "idle");
    const tASecond = makeThread("t-second", "proj-a2", "Second App Alpha", "running");
    const storeA = registry.getStore(envAlphaId)!;
    storeA.applyShellMessage({
      type: "snapshot",
      seq: 2,
      projects: [projA1, projA2],
      threads: [tAShared, tASecond],
    });
    storeA.applyThreadMessage("t-shared", {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(tAShared, true),
    });
    storeA.applyThreadMessage("t-second", {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(tASecond, false),
    });

    const projB1 = makeProject("proj-a1", "app", "/tmp/beta/app-1");
    const tBShared = makeThread("t-shared", "proj-a1", "Shared ID Beta", "idle");
    const storeB = registry.getStore(envBetaId)!;
    storeB.applyShellMessage({
      type: "snapshot",
      seq: 2,
      projects: [projB1],
      threads: [tBShared],
    });
    storeB.applyThreadMessage("t-shared", {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(tBShared, false),
    });

    // Colon-containing IDs that would collide under naive `${envId}:${threadId}` keying.
    const projC1 = makeProject("proj-c1", "app", "/tmp/colon/1");
    const tC1 = makeThread("t:2", "proj-c1", "Colon Thread 1", "idle");
    const storeC1 = registry.getStore(envColonId)!;
    storeC1.applyShellMessage({
      type: "snapshot",
      seq: 2,
      projects: [projC1],
      threads: [tC1],
    });
    storeC1.applyThreadMessage("t:2", {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(tC1, false),
    });

    const projC2 = makeProject("proj-c2", "app", "/tmp/colon/2");
    const tC2 = makeThread("1:t:2", "proj-c2", "Colon Thread 2", "idle");
    const storeC2 = registry.getStore(envColonAltId)!;
    storeC2.applyShellMessage({
      type: "snapshot",
      seq: 2,
      projects: [projC2],
      threads: [tC2],
    });
    storeC2.applyThreadMessage("1:t:2", {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(tC2, false),
    });
  };

  const setupFresh = async () => {
    await Storage.clear();
    const savedA = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7341,
      useTls: false,
      code: "ok",
      deviceLabel: "Fixture",
    });
    const savedB = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7342,
      useTls: false,
      code: "ok",
      deviceLabel: "Fixture",
    });
    const savedC1 = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7343,
      useTls: false,
      code: "ok",
      deviceLabel: "Fixture",
    });
    const savedC2 = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7344,
      useTls: false,
      code: "ok",
      deviceLabel: "Fixture",
    });
    seedEnvironmentStores(
      savedA.environmentId,
      savedB.environmentId,
      savedC1.environmentId,
      savedC2.environmentId,
    );
    registry.selectEnvironmentProjectThread(savedA.environmentId, "proj-a1", "t-shared");
    ready.set(true);
  };

  const setupReopen = async () => {
    await registry.init();
    seedEnvironmentStores("env-alpha", "env-beta", "env:1", "env");
    registry.selectEnvironmentProjectThread("env-alpha", "proj-a1", "t-shared");
    ready.set(true);
  };

  const statusLine = computed(() => {
    const env = registry.activeEnvironmentId() ?? "none";
    const proj = registry.activeProjectId() ?? "none";
    const thread = registry.activeThreadId() ?? "none";
    return `ctx|${env}|${proj}|${thread}|dispatched=${dispatched().length}|focus=${focusEvents().join(",")}`;
  });

  return (
    <View class="flex-1 bg-background">
      <View class="flex-row flex-wrap gap-1 p-2">
        <Button testID="iso-init-fresh" onPress={() => void setupFresh()}>
          <Text>Init fresh</Text>
        </Button>
        <Button testID="iso-init-reopen" onPress={() => void setupReopen()}>
          <Text>Init reopen</Text>
        </Button>
        <Button
          testID="iso-go-alpha-shared"
          onPress={() =>
            registry.selectEnvironmentProjectThread("env-alpha", "proj-a1", "t-shared")
          }
        >
          <Text>Alpha shared</Text>
        </Button>
        <Button
          testID="iso-go-alpha-second"
          onPress={() =>
            registry.selectEnvironmentProjectThread("env-alpha", "proj-a2", "t-second")
          }
        >
          <Text>Alpha second</Text>
        </Button>
        <Button
          testID="iso-go-beta-shared"
          onPress={() =>
            registry.selectEnvironmentProjectThread("env-beta", "proj-a1", "t-shared")
          }
        >
          <Text>Beta shared</Text>
        </Button>
        <Button
          testID="iso-go-colon-1"
          onPress={() => registry.selectEnvironmentProjectThread("env:1", "proj-c1", "t:2")}
        >
          <Text>Colon 1</Text>
        </Button>
        <Button
          testID="iso-go-colon-2"
          onPress={() => registry.selectEnvironmentProjectThread("env", "proj-c2", "1:t:2")}
        >
          <Text>Colon 2</Text>
        </Button>
        <Button
          testID="iso-toggle-pending"
          onPress={() => pendingMode.update((v) => !v)}
        >
          <Text>{pendingMode() ? "Pending ON" : "Pending OFF"}</Text>
        </Button>
        <Button
          testID="iso-resolve-pending"
          onPress={() => {
            const p = pending;
            pending = null;
            p?.resolve({
              commandId: String(p.command.commandId ?? "cmd-1"),
              aggregateKind: "thread",
              aggregateId: String(p.command.threadId ?? "t-shared"),
              commandType: String(p.command.type ?? "runSendMessage"),
              acceptedAt: "2026-01-01T00:00:02Z",
              resultSequence: 3,
              status: "accepted",
            });
          }}
        >
          <Text>Resolve pending</Text>
        </Button>
        <Button
          testID="iso-reject-pending"
          onPress={() => {
            const p = pending;
            pending = null;
            p?.reject(new Error("alpha-send-failed"));
          }}
        >
          <Text>Reject pending</Text>
        </Button>
      </View>

      <Text testID="iso-status">{statusLine()}</Text>
      <Text testID="iso-dispatched">{dispatched().join(" ;; ")}</Text>

      <If when={ready()}>
        <ChatComposer registry={registry} />
      </If>
    </View>
  );
}

mount(ComposerIsolationFixture);
