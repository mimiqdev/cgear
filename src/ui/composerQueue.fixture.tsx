import { mount, signal, Storage, Text, View } from "nsh";
import { Button } from "nsh/base";

import type {
  ChatAttachment,
  EnvironmentDescriptor,
  ProjectShell,
  RunRecord,
  ThreadDetail,
  ThreadShell,
  TurnItem,
} from "../contracts";
import { ClientRegistry } from "../runtime";
import { Timeline } from "./Timeline";
import { ChatComposer } from "./ChatComposer";

const ONE_PIXEL_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const ONE_PIXEL_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const envDescriptor: EnvironmentDescriptor = {
  environmentId: "env-a32",
  name: "A32 Host",
  version: "0.1.0",
  protocolVersion: 1,
  listenAddr: "127.0.0.1:7342",
  requiresPairing: true,
  providers: [
    {
      instanceId: "pi",
      driver: "pi",
      displayName: "Pi",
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
      },
      models: [{ id: "default", label: "Pi default", isDefault: true, options: [] }],
    },
  ],
};

const project: ProjectShell = {
  id: "proj-a32",
  title: "A32 Demo",
  workspaceRoot: "/tmp/a32-demo",
  defaultModelSelection: null,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  archivedAt: null,
};

function makeThread(
  id: string,
  title: string,
  status: ThreadShell["status"] = "idle",
  activeRunId: string | null = null,
): ThreadShell {
  return {
    id,
    projectId: "proj-a32",
    title,
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    status,
    activeRunId,
    latestRunId: activeRunId,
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

interface QueueActor {
  createdBy: RunRecord["createdBy"];
  creationSource: RunRecord["creationSource"];
}

const USER_ACTOR: QueueActor = { createdBy: "user", creationSource: "client" };
const AUTOMATIC_ACTOR: QueueActor = { createdBy: "agent", creationSource: "server" };

function makeQueuedRun(
  threadId: string,
  runId: string,
  queueOrder: number,
  attachments?: ChatAttachment[],
  actor: QueueActor = USER_ACTOR,
): RunRecord {
  return {
    id: runId,
    threadId,
    ordinal: queueOrder + 1,
    status: "queued",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    createdBy: actor.createdBy,
    creationSource: actor.creationSource,
    requestedAt: `2026-01-01T00:00:0${queueOrder}Z`,
    startedAt: null,
    completedAt: null,
    error: null,
    queueOrder,
    ...(attachments ? { attachments } : {}),
  };
}

function makeUserItem(
  threadId: string,
  runId: string,
  text: string,
  actor: QueueActor = USER_ACTOR,
): TurnItem {
  return {
    type: "user_message",
    id: `msg-${runId}`,
    threadId,
    runId,
    createdBy: actor.createdBy,
    creationSource: actor.creationSource,
    text,
    createdAt: "2026-01-01T00:00:01Z",
  };
}

function makeActiveRun(threadId: string, runId: string): RunRecord {
  return {
    id: runId,
    threadId,
    ordinal: 0,
    status: "running",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "client",
    requestedAt: "2026-01-01T00:00:00Z",
    startedAt: "2026-01-01T00:00:00Z",
    completedAt: null,
    error: null,
  };
}

function makeDetail(
  thread: ThreadShell,
  runs: RunRecord[],
  items: TurnItem[],
  seq: number,
): ThreadDetail {
  return {
    thread,
    runs,
    items,
    pendingRequests: [],
    delegatedTasks: [],
    checkpoints: [],
    seq,
  };
}

const queuedAttachments: ChatAttachment[] = [
  {
    id: "q-img-1",
    name: "first-queued.png",
    mimeType: "image/png",
    sizeBytes: 68,
    dataBase64: ONE_PIXEL_BASE64,
  },
  {
    id: "q-img-2",
    name: "second-queued.png",
    mimeType: "image/png",
    sizeBytes: 68,
    dataBase64: ONE_PIXEL_BASE64,
  },
  {
    id: "q-doc-1",
    name: "notes.pdf",
    mimeType: "application/pdf",
    sizeBytes: 512,
  },
];

function ComposerQueueFixture() {
  const registry = new ClientRegistry();
  const active = signal("none");
  const pendingMode = signal(false);
  let pendingEdit: {
    resolve: (receipt: {
      commandId: string;
      aggregateKind: "thread";
      aggregateId: string;
      commandType: string;
      acceptedAt: string;
      resultSequence: number;
      status: "accepted" | "rejected";
      error?: string;
    }) => void;
    reject: (err: Error) => void;
  } | null = null;
  const origEditQueuedRun = registry.editQueuedRun.bind(registry);
  registry.editQueuedRun = async (envId, threadId, runId, text, attachments) => {
    if (!pendingMode()) {
      return origEditQueuedRun(envId, threadId, runId, text, attachments);
    }
    return new Promise((resolve, reject) => {
      pendingEdit = { resolve, reject };
    });
  };
  let envIdRef: string | null = null;
  let seq = 2;

  const pushDetail = (thread: ThreadShell, runs: RunRecord[], items: TurnItem[]) => {
    if (envIdRef === null) return;
    seq += 1;
    const store = registry.getStore(envIdRef)!;
    store.applyShellMessage({
      type: "threadUpserted",
      seq,
      thread,
    });
    store.applyThreadMessage(thread.id, {
      type: "snapshot",
      seq,
      detail: makeDetail(thread, runs, items, seq),
    });
  };

  const setup = async (options?: {
    running?: boolean;
    many?: boolean;
    clearStorage?: boolean;
    mixed?: boolean;
    automaticOnly?: boolean;
    held?: boolean;
  }) => {
    if (options?.clearStorage !== false) {
      await Storage.clear();
    }
    const saved = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7342,
      useTls: false,
      code: "ok",
      deviceLabel: "Fixture",
    });
    envIdRef = saved.environmentId;
    const store = registry.getStore(saved.environmentId)!;
    const isRunning = options?.running === true;
    const baseThread = makeThread(
      "t-q-1",
      "Queue One",
      isRunning ? "running" : "idle",
      isRunning ? "r-active" : null,
    );
    const t1: ThreadShell = options?.held ? { ...baseThread, queueHeld: true } : baseThread;
    const t2 = makeThread("t-q-2", "Queue Two");

    const runs: RunRecord[] = [];
    const items: TurnItem[] = [];
    if (isRunning) {
      runs.push(makeActiveRun("t-q-1", "r-active"));
      items.push(makeUserItem("t-q-1", "r-active", "Active turn"));
    }
    if (options?.mixed) {
      runs.push(makeQueuedRun("t-q-1", "a-1", 1, undefined, AUTOMATIC_ACTOR));
      items.push(makeUserItem("t-q-1", "a-1", "Automatic delivery one", AUTOMATIC_ACTOR));
      runs.push(makeQueuedRun("t-q-1", "q-1", 2, queuedAttachments));
      items.push(makeUserItem("t-q-1", "q-1", "Original queued message"));
      runs.push(makeQueuedRun("t-q-1", "a-2", 3, undefined, AUTOMATIC_ACTOR));
      items.push(makeUserItem("t-q-1", "a-2", "Automatic delivery two", AUTOMATIC_ACTOR));
      runs.push(makeQueuedRun("t-q-1", "q-2", 4));
      items.push(makeUserItem("t-q-1", "q-2", "Second queued message"));
    } else if (options?.automaticOnly) {
      runs.push(makeQueuedRun("t-q-1", "a-1", 1, undefined, AUTOMATIC_ACTOR));
      items.push(makeUserItem("t-q-1", "a-1", "Automatic delivery one", AUTOMATIC_ACTOR));
      runs.push(makeQueuedRun("t-q-1", "a-2", 2, undefined, AUTOMATIC_ACTOR));
      items.push(makeUserItem("t-q-1", "a-2", "Automatic delivery two", AUTOMATIC_ACTOR));
    } else {
      runs.push(makeQueuedRun("t-q-1", "q-1", 1, queuedAttachments));
      items.push(makeUserItem("t-q-1", "q-1", "Original queued message"));
      if (options?.many) {
        runs.push(makeQueuedRun("t-q-1", "q-2", 2));
        items.push(makeUserItem("t-q-1", "q-2", "Second queued message"));
        runs.push(makeQueuedRun("t-q-1", "q-3", 3));
        items.push(makeUserItem("t-q-1", "q-3", "Third queued message"));
        runs.push(makeQueuedRun("t-q-1", "q-4", 4));
        items.push(makeUserItem("t-q-1", "q-4", "Fourth queued message"));
      }
    }

    store.applyShellMessage({
      type: "snapshot",
      seq: 2,
      projects: [project],
      threads: [t1, t2],
    });
    store.applyThreadMessage(t1.id, {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(t1, runs, items, 2),
    });
    store.applyThreadMessage(t2.id, {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(t2, [], [], 2),
    });
    registry.selectEnvironmentProjectThread(saved.environmentId, project.id, t1.id);
    active.set("t-q-1");
  };

  const switchTo = (threadId: string) => {
    if (envIdRef === null) return;
    registry.selectEnvironmentProjectThread(envIdRef, project.id, threadId);
    active.set(threadId);
  };

  const settleQueue = () => {
    const tid = "t-q-1";
    const running = makeActiveRun(tid, "q-1");
    const cancelled = (id: string): RunRecord => ({
      ...makeQueuedRun(tid, id, 2), status: "cancelled", queueOrder: undefined,
    });
    pushDetail(makeThread(tid, "Queue One", "running", running.id),
      [running, cancelled("q-2"), cancelled("q-3")],
      [
        makeUserItem(tid, "q-1", "Original queued message"),
        makeUserItem(tid, "q-2", "Second queued message"),
        makeUserItem(tid, "q-3", "Third queued message"),
        { ...makeUserItem(tid, "q-1", "Third queued message"), id: "steer" },
      ]);
  };

  const simulateExternalRemoval = () => {
    const t1 = makeThread("t-q-1", "Queue One", "idle", null);
    pushDetail(t1, [], []);
  };

  const reflectSavedText = (text: string) => {
    const t1 = makeThread("t-q-1", "Queue One", "idle", null);
    const run = makeQueuedRun("t-q-1", "q-1", 1, queuedAttachments);
    pushDetail(t1, [run], [makeUserItem("t-q-1", "q-1", text)]);
  };

  const seedOverLimitDraft = () => {
    if (envIdRef === null) return;
    void registry.setDraft(envIdRef, "t-q-1", "x".repeat(120_005));
  };

  return (
    <View class="flex-1 bg-background">
      <View class="flex-row flex-wrap gap-1 p-2">
        <Button testID="a32-settle" onPress={settleQueue}><Text>Settle queue</Text></Button>
        <Button testID="a32-init" onPress={() => void setup({ many: true })}>
          <Text>Init</Text>
        </Button>
        <Button testID="a32-init-running" onPress={() => void setup({ running: true })}>
          <Text>Init running</Text>
        </Button>
        <Button testID="a32-init-keep-storage" onPress={() => void setup({ clearStorage: false })}>
          <Text>Init reload</Text>
        </Button>
        <Button
          testID="a32-init-mixed"
          onPress={() => void setup({ mixed: true, running: true })}
        >
          <Text>Init mixed</Text>
        </Button>
        <Button
          testID="a32-init-mixed-held"
          onPress={() => void setup({ mixed: true, running: true, held: true })}
        >
          <Text>Init mixed held</Text>
        </Button>
        <Button
          testID="a32-init-mixed-keep-storage"
          onPress={() => void setup({ mixed: true, running: true, clearStorage: false })}
        >
          <Text>Init mixed reload</Text>
        </Button>
        <Button
          testID="a32-init-auto-only"
          onPress={() => void setup({ automaticOnly: true, running: true })}
        >
          <Text>Init auto only</Text>
        </Button>
        <Button
          testID="a32-init-auto-only-held"
          onPress={() => void setup({ automaticOnly: true, running: true, held: true })}
        >
          <Text>Init auto held</Text>
        </Button>
        <Button testID="a32-go-t1" onPress={() => switchTo("t-q-1")}>
          <Text>T1</Text>
        </Button>
        <Button testID="a32-go-t2" onPress={() => switchTo("t-q-2")}>
          <Text>T2</Text>
        </Button>
        <Button testID="a32-drop-q1" onPress={simulateExternalRemoval}>
          <Text>Drop q1</Text>
        </Button>
        <Button testID="a32-reflect-edited" onPress={() => reflectSavedText("Updated queued text")}>
          <Text>Reflect edited</Text>
        </Button>
        <Button testID="a32-seed-over-limit" onPress={seedOverLimitDraft}>
          <Text>Over limit</Text>
        </Button>
        <Button testID="a32-toggle-pending" onPress={() => pendingMode.update((v) => !v)}>
          <Text>{pendingMode() ? "Pending ON" : "Pending OFF"}</Text>
        </Button>
        <Button
          testID="a32-resolve-edit"
          onPress={() => {
            const p = pendingEdit;
            pendingEdit = null;
            p?.resolve({
              commandId: "cmd-bg-ok",
              aggregateKind: "thread",
              aggregateId: "t-q-1",
              commandType: "runEditQueued",
              acceptedAt: "2026-01-01T00:00:05Z",
              resultSequence: 9,
              status: "accepted",
            });
          }}
        >
          <Text>Resolve edit</Text>
        </Button>
        <Button
          testID="a32-reject-edit"
          onPress={() => {
            const p = pendingEdit;
            pendingEdit = null;
            p?.reject(new Error("bg edit failed"));
          }}
        >
          <Text>Reject edit</Text>
        </Button>
        <Text testID="a32-state">{`ctx|${active()}`}</Text>
      </View>

      <View class="flex-1"><Timeline registry={registry} /></View>

      <ChatComposer registry={registry} />
      <Text testID="a32-png-marker">{ONE_PIXEL_PNG.slice(0, 10)}</Text>
    </View>
  );
}

mount(ComposerQueueFixture);
