import { mount, signal, Storage, Text, View } from "nsh";
import { Button } from "nsh/base";

import type {
  DelegatedTaskRecord,
  EnvironmentDescriptor,
  ProjectShell,
  RuntimeMode,
  RuntimeRequest,
  ThreadDetail,
  ThreadShell,
  TurnItem,
} from "../contracts";
import { ClientRegistry } from "../runtime";
import { ApprovalBar } from "./ApprovalBar";

const envADescriptor: EnvironmentDescriptor = {
  environmentId: "env-a",
  name: "Env A",
  version: "0.1.0",
  protocolVersion: 1,
  listenAddr: "127.0.0.1:7341",
  requiresPairing: true,
  providers: [],
};

const envBDescriptor: EnvironmentDescriptor = {
  environmentId: "env-b",
  name: "Env B",
  version: "0.1.0",
  protocolVersion: 1,
  listenAddr: "127.0.0.1:7342",
  requiresPairing: true,
  providers: [],
};

function makeProject(id: string): ProjectShell {
  return {
    id,
    title: `Project ${id}`,
    workspaceRoot: `/tmp/${id}`,
    defaultModelSelection: null,
    createdAt: "2026-12-23T00:00:00Z",
    updatedAt: "2026-12-23T00:00:00Z",
    archivedAt: null,
  };
}

function makeThread(
  id: string,
  projectId: string,
  runtimeMode: RuntimeMode = "approval-required",
  parentThreadId: string | null = null,
): ThreadShell {
  return {
    id,
    projectId,
    title: `Thread ${id}`,
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default" },
    runtimeMode,
    interactionMode: "default",
    lineage: {
      parentThreadId,
      relationshipToParent: parentThreadId === null ? null : "subagent",
      rootThreadId: parentThreadId ?? id,
    },
    status: "waiting_approval",
    activeRunId: `run-${id}`,
    latestRunId: `run-${id}`,
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount: 0,
    lastError: null,
    latestMessagePreview: "waiting",
    createdAt: "2026-12-23T00:00:00Z",
    updatedAt: "2026-12-23T00:01:00Z",
    archivedAt: null,
  };
}

function makeApprovalRequest(
  id: string,
  threadId: string,
  prompt = `Approve ${id}`,
  runId: string | null = `run-${threadId}`,
): RuntimeRequest {
  return {
    id,
    threadId,
    runId,
    kind: "command",
    status: "pending",
    prompt,
    reason: "Needs operator approval",
    toolName: "shell",
    input: { command: `echo ${id}` },
    createdAt: "2026-12-23T00:01:00Z",
    resolvedAt: null,
  };
}

function makeQuestionRequest(id: string, threadId: string): RuntimeRequest {
  return {
    id,
    threadId,
    runId: `run-${threadId}`,
    kind: "user-input",
    status: "pending",
    prompt: "Pick a target",
    questions: [
      {
        id: "target",
        header: "Target",
        question: "Which target should run?",
        options: [
          { label: "Unit", description: "Fast unit suite", value: "unit" },
          { label: "Integration", description: "Full integration suite", value: "integration" },
        ],
        allowCustomAnswer: true,
        multiSelect: false,
      },
    ],
    createdAt: "2026-12-23T00:01:00Z",
    resolvedAt: null,
  };
}

function makeMultiQuestionRequest(id: string, threadId: string): RuntimeRequest {
  return {
    id,
    threadId,
    runId: `run-${threadId}`,
    kind: "user-input",
    status: "pending",
    prompt: "Configure rollout",
    questions: [
      {
        id: "mode",
        header: "Mode",
        question: "How should rollout proceed?",
        options: [
          { label: "Canary", description: "Gradual rollout", value: "canary" },
          { label: "Full", description: "All traffic", value: "full" },
        ],
        allowCustomAnswer: true,
        multiSelect: false,
      },
      {
        id: "checks",
        header: "Checks",
        question: "Which checks should run?",
        options: [
          { label: "Unit", description: "Fast unit tests", value: "unit" },
          { label: "E2E", description: "End-to-end tests", value: "e2e" },
        ],
        allowCustomAnswer: true,
        multiSelect: true,
      },
      {
        id: "confirm",
        header: "Confirm",
        question: "Proceed with release?",
        options: [
          { label: "Ship", description: "Deploy now", value: "ship" },
          { label: "Hold", description: "Wait for review", value: "hold" },
        ],
        allowCustomAnswer: false,
        multiSelect: false,
      },
    ],
    createdAt: "2026-12-23T00:01:00Z",
    resolvedAt: null,
  };
}

function makeMcpMultiConstraintRequest(id: string, threadId: string): RuntimeRequest {
  return {
    id,
    threadId,
    runId: `run-${threadId}`,
    kind: "user-input",
    status: "pending",
    prompt: "Select tags",
    input: {
      mode: "form",
      serverName: "test",
      fields: [
        { key: "tags", required: true, minItems: 2, maxItems: 2 },
        { key: "note", required: false },
      ],
    },
    questions: [
      {
        id: "tags",
        header: "Tags",
        question: "Pick exactly two tags",
        options: [
          { label: "Alpha", description: "", value: "alpha" },
          { label: "Beta", description: "", value: "beta" },
          { label: "Gamma", description: "", value: "gamma" },
        ],
        allowCustomAnswer: false,
        multiSelect: true,
      },
      {
        id: "note",
        header: "Note",
        question: "Optional release note",
        options: [],
        allowCustomAnswer: true,
        multiSelect: false,
      },
    ],
    createdAt: "2026-12-23T00:01:00Z",
    resolvedAt: null,
  };
}

function makeDetail(
  thread: ThreadShell,
  pendingRequests: RuntimeRequest[],
  delegatedTasks: DelegatedTaskRecord[] = [],
  items: TurnItem[] = [],
  runMode?: RuntimeMode,
): ThreadDetail {
  return {
    thread: { ...thread, pendingRequestCount: pendingRequests.length },
    runs: [
      {
        id: `run-${thread.id}`,
        threadId: thread.id,
        ordinal: 1,
        status: "running",
        providerInstanceId: thread.providerInstanceId,
        modelSelection: thread.modelSelection,
        runtimeMode: runMode ?? thread.runtimeMode,
        interactionMode: thread.interactionMode,
        createdBy: "user",
        creationSource: "client",
        requestedAt: "2026-12-23T00:00:30Z",
        startedAt: "2026-12-23T00:00:30Z",
        completedAt: null,
        error: null,
      },
    ],
    items,
    pendingRequests,
    delegatedTasks,
    checkpoints: [],
    seq: 2,
  };
}

function makeChildTask(parentThreadId: string, childThreadId: string): DelegatedTaskRecord {
  return {
    taskId: "task-child-1",
    parentThreadId,
    parentRunId: `run-${parentThreadId}`,
    childThreadId,
    childRunId: `run-${childThreadId}`,
    title: "Child Worker",
    modelSelection: { instanceId: "pi", model: "default" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    workState: "working",
    status: "running",
    hasPendingQuestion: false,
    hasPendingApproval: true,
    createdAt: "2026-12-23T00:00:40Z",
    updatedAt: "2026-12-23T00:01:00Z",
    completedAt: null,
  };
}

function ApprovalBarFixture() {
  const registry = new ClientRegistry();
  const status = signal("idle");
  const dedupDispatchCount = signal(0);
  const envASeq = new Map<string, number>();
  const envBSeq = new Map<string, number>();
  let releaseDedup: (() => void) | null = null;
  const origDispatch = registry.dispatchCommand.bind(registry);

  const nextSeq = (map: Map<string, number>, key: string): number => {
    const next = (map.get(key) ?? 2) + 1;
    map.set(key, next);
    return next;
  };

  const pairEnv = async (
    port: number,
    code: string,
    descriptor: EnvironmentDescriptor,
  ) => {
    const saved = await registry.pairAndConnect({
      host: "127.0.0.1",
      port,
      useTls: false,
      code,
      deviceLabel: descriptor.name,
    });
    return saved;
  };

  const setupDedup = async () => {
    await Storage.clear();
    releaseDedup = null;
    dedupDispatchCount.set(0);
    registry.dispatchCommand = async (envId, command) => {
      if (command.type === "runtimeRequestRespond" && command.requestId === "req-1") {
        dedupDispatchCount.update((n) => (n ?? 0) + 1);
        await new Promise<void>((resolve) => {
          releaseDedup = resolve;
        });
      }
      return origDispatch(envId, command);
    };
    const envA = await pairEnv(7341, "full", envADescriptor);
    const store = registry.getStore(envA.environmentId)!;
    const project = makeProject("proj-a");
    const tA = makeThread("thread-a", project.id, "full-access");
    const tB = makeThread("thread-b", project.id, "full-access");
    store.applyShellMessage({ type: "snapshot", seq: 2, projects: [project], threads: [tA, tB] });
    store.applyThreadMessage(tA.id, {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(tA, [makeApprovalRequest("req-1", tA.id)]),
    });
    store.applyThreadMessage(tB.id, {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(tB, [makeApprovalRequest("req-2", tB.id)]),
    });
    registry.selectEnvironmentProjectThread(envA.environmentId, project.id, tA.id);
    status.set("ready:dedup");
  };

  const setupRetry = async () => {
    await Storage.clear();
    const envA = await pairEnv(7341, "full", envADescriptor);
    const store = registry.getStore(envA.environmentId)!;
    const project = makeProject("proj-a");
    const tA = makeThread("thread-a", project.id, "full-access");
    store.applyShellMessage({ type: "snapshot", seq: 2, projects: [project], threads: [tA] });
    store.applyThreadMessage(tA.id, {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(tA, [
        makeApprovalRequest("req-1", tA.id),
        makeApprovalRequest("req-2", tA.id),
        makeApprovalRequest("req-3", tA.id),
      ]),
    });
    registry.selectEnvironmentProjectThread(envA.environmentId, project.id, tA.id);
    status.set("ready:retry");
  };

  const setupConvergence = async () => {
    await Storage.clear();
    const envA = await pairEnv(7341, "full", envADescriptor);
    const store = registry.getStore(envA.environmentId)!;
    const project = makeProject("proj-a");
    const tParent = makeThread("thread-parent", project.id, "full-access");
    const tChild = makeThread("thread-child", project.id, "approval-required", tParent.id);
    const task = makeChildTask(tParent.id, tChild.id);
    store.applyShellMessage({
      type: "snapshot",
      seq: 2,
      projects: [project],
      threads: [tParent, tChild],
    });
    store.applyThreadMessage(tParent.id, {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(
        tParent,
        [makeApprovalRequest("req-race-1", tParent.id)],
        [task],
      ),
    });
    store.applyThreadMessage(tChild.id, {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(tChild, [makeApprovalRequest("req-child-1", tChild.id)]),
    });
    registry.selectEnvironmentProjectThread(envA.environmentId, project.id, tParent.id);
    status.set("ready:convergence");
  };

  const setupSwitching = async () => {
    await Storage.clear();
    const envA = await pairEnv(7341, "full", envADescriptor);
    const envB = await pairEnv(7342, "full", envBDescriptor);
    const storeA = registry.getStore(envA.environmentId)!;
    const storeB = registry.getStore(envB.environmentId)!;
    const projA = makeProject("proj-a");
    const projB = makeProject("proj-b");
    const tA = makeThread("thread-a", projA.id, "full-access");
    const tA2 = makeThread("thread-a2", projA.id, "full-access");
    const tB = makeThread("thread-b", projB.id, "full-access");
    storeA.applyShellMessage({
      type: "snapshot",
      seq: 2,
      projects: [projA],
      threads: [tA, tA2],
    });
    storeA.applyThreadMessage(tA.id, {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(tA, [makeApprovalRequest("shared-req-1", tA.id, "Env A Thread A")]),
    });
    storeA.applyThreadMessage(tA2.id, {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(tA2, [makeApprovalRequest("shared-req-1", tA2.id, "Env A Thread A2")]),
    });
    storeB.applyShellMessage({
      type: "snapshot",
      seq: 2,
      projects: [projB],
      threads: [tB],
    });
    storeB.applyThreadMessage(tB.id, {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(tB, [makeApprovalRequest("shared-req-1", tB.id, "Env B Thread B")]),
    });
    registry.selectEnvironmentProjectThread(envA.environmentId, projA.id, tA.id);
    status.set("ready:switch");
  };

  const setupPermissions = async (code: "approval" | "auto" | "full") => {
    await Storage.clear();
    const envA = await pairEnv(7341, code, envADescriptor);
    const store = registry.getStore(envA.environmentId)!;
    const seq = code === "approval" ? 2 : code === "auto" ? 10 : 20;
    const project = makeProject("proj-a");
    const tPerm = makeThread(
      "thread-perm",
      project.id,
      code === "auto" ? "auto" : code === "full" ? "full-access" : "approval-required",
    );
    const tFull = makeThread("thread-full", project.id, "full-access");
    store.applyShellMessage({
      type: "snapshot",
      seq,
      projects: [project],
      threads: [tPerm, tFull],
    });
    store.applyThreadMessage(tPerm.id, {
      type: "snapshot",
      seq,
      detail: makeDetail(tPerm, [
        makeApprovalRequest(`req-perm-${code}`, tPerm.id, "Approve under session ceiling"),
      ]),
    });
    store.applyThreadMessage(tFull.id, {
      type: "snapshot",
      seq,
      detail: makeDetail(tFull, [
        makeApprovalRequest("req-perm-high", tFull.id, "Full-access request"),
      ]),
    });
    registry.selectEnvironmentProjectThread(envA.environmentId, project.id, tPerm.id);
    status.set(`ready:perm:${code}`);
  };

  const setupQuestion = async (mcp = false) => {
    await Storage.clear();
    const envA = await pairEnv(7341, "full", envADescriptor);
    const store = registry.getStore(envA.environmentId)!;
    const project = makeProject("proj-a");
    const tQ = makeThread("thread-q", project.id, "full-access");
    store.applyShellMessage({ type: "snapshot", seq: 2, projects: [project], threads: [tQ] });
    store.applyThreadMessage(tQ.id, {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(tQ, mcp ? [
        { ...makeApprovalRequest("permission", tQ.id), kind: "permission",
          input: { mode: "form", serverName: "test", options: [
            { decision: "acceptForSession", label: "Allow for this test session" },
          ] } },
        ...["optional", "cancel", "decline"].map(id => ({
          ...makeQuestionRequest(id, tQ.id),
          input: { mode: "form", serverName: "test", fields: [{ key: "target", required: false }] },
        })),
      ] : [makeQuestionRequest("q-1", tQ.id)]),
    });
    registry.selectEnvironmentProjectThread(envA.environmentId, project.id, tQ.id);
    status.set("ready:question");
  };

  const setupMultiQuestion = async (options?: {
    withSecondCard?: boolean;
    withMcpConstraint?: boolean;
    deferDispatch?: boolean;
  }) => {
    await Storage.clear();
    releaseDedup = null;
    dedupDispatchCount.set(0);
    if (options?.deferDispatch) {
      registry.dispatchCommand = async (envId, command) => {
        if (command.type === "runtimeRequestRespond" && command.requestId === "mq-1") {
          dedupDispatchCount.update((n) => (n ?? 0) + 1);
          await new Promise<void>((resolve) => {
            releaseDedup = resolve;
          });
        }
        return origDispatch(envId, command);
      };
    } else {
      registry.dispatchCommand = origDispatch;
    }
    const envA = await pairEnv(7341, "full", envADescriptor);
    const store = registry.getStore(envA.environmentId)!;
    const project = makeProject("proj-a");
    const threadId = options?.withMcpConstraint ? "thread-mcp-mq" : "thread-mq";
    const tQ = makeThread(threadId, project.id, "full-access");
    const reqs: RuntimeRequest[] = options?.withMcpConstraint
      ? [makeMcpMultiConstraintRequest("mcp-mq", tQ.id)]
      : [makeMultiQuestionRequest("mq-1", tQ.id)];
    if (options?.withSecondCard) {
      reqs.push(makeMultiQuestionRequest("mq-2", tQ.id));
    }
    const seq = nextSeq(envASeq, tQ.id);
    store.applyShellMessage({ type: "snapshot", seq, projects: [project], threads: [tQ] });
    store.applyThreadMessage(tQ.id, {
      type: "snapshot",
      seq,
      detail: makeDetail(tQ, reqs),
    });
    registry.selectEnvironmentProjectThread(envA.environmentId, project.id, tQ.id);
    status.set("ready:multi-question");
  };

  const setupMultiQuestionIsolation = async () => {
    await Storage.clear();
    registry.dispatchCommand = origDispatch;
    const envA = await pairEnv(7341, "full", envADescriptor);
    const envB = await pairEnv(7342, "full", envBDescriptor);
    const storeA = registry.getStore(envA.environmentId)!;
    const storeB = registry.getStore(envB.environmentId)!;
    const projA = makeProject("proj-a");
    const projB = makeProject("proj-b");
    const tA = makeThread("thread-a", projA.id, "full-access");
    const tA2 = makeThread("thread-a2", projA.id, "full-access");
    const tB = makeThread("thread-b", projB.id, "full-access");
    storeA.applyShellMessage({
      type: "snapshot",
      seq: 2,
      projects: [projA],
      threads: [tA, tA2],
    });
    storeA.applyThreadMessage(tA.id, {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(tA, [makeMultiQuestionRequest("shared-mq", tA.id)]),
    });
    storeA.applyThreadMessage(tA2.id, {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(tA2, [makeMultiQuestionRequest("shared-mq", tA2.id)]),
    });
    storeB.applyShellMessage({
      type: "snapshot",
      seq: 2,
      projects: [projB],
      threads: [tB],
    });
    storeB.applyThreadMessage(tB.id, {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(tB, [makeMultiQuestionRequest("shared-mq", tB.id)]),
    });
    registry.selectEnvironmentProjectThread(envA.environmentId, projA.id, tA.id);
    status.set("ready:multi-isolation");
  };

  const reloadThreadDetail = (envId: string, threadId: string, requestId: string) => {
    const store = registry.getStore(envId);
    if (store === null) return;
    const seqMap = envId === "env-b" ? envBSeq : envASeq;
    const existing = store.getThreadDetail(threadId);
    if (existing === null) return;
    const req = existing.pendingRequests.find((entry) => entry.id === requestId);
    store.applyThreadMessage(threadId, {
      type: "snapshot",
      seq: nextSeq(seqMap, threadId),
      detail: {
        ...existing,
        seq: (envId === "env-b" ? envBSeq : envASeq).get(threadId) ?? 3,
        pendingRequests: req ? [req] : existing.pendingRequests,
      },
    });
  };

  const resolveRequest = (envId: string, threadId: string, requestId: string, reqStatus: "approved" | "answered") => {
    const store = registry.getStore(envId);
    if (store === null) return;
    const seqMap = envId === "env-b" ? envBSeq : envASeq;
    const req = store
      .getThreadDetail(threadId)
      ?.pendingRequests.find((entry) => entry.id === requestId);
    const base = req ?? makeApprovalRequest(requestId, threadId);
    store.applyThreadMessage(threadId, {
      type: "requestUpdated",
      seq: nextSeq(seqMap, threadId),
      request: {
        ...base,
        status: reqStatus,
        resolvedAt: "2026-12-23T00:02:00Z",
      },
    });
  };

  const emitDeliveryFailure = (threadId: string, requestId: string) => {
    const store = registry.getStore("env-a");
    if (store === null) return;
    const item: TurnItem = {
      type: "error",
      id: `turn-item:runtime-request-delivery-failure:${requestId}`,
      threadId,
      runId: `run-${threadId}`,
      message: "simulated provider transport error",
      code: "runtime_request_delivery_failed",
      retryable: true,
      createdAt: "2026-12-23T00:03:00Z",
    };
    store.applyThreadMessage(threadId, {
      type: "itemUpserted",
      seq: nextSeq(envASeq, threadId),
      item,
    });
  };

  const lastFocused = signal("none");
  return (
    <View class="flex-1 bg-background p-4 gap-3">
      <View class="flex-row flex-wrap gap-1.5">
        <Button testID="setup-dedup" onPress={() => void setupDedup()}><Text>Dedup</Text></Button>
        <Button testID="setup-retry" onPress={() => void setupRetry()}><Text>Retry</Text></Button>
        <Button testID="setup-convergence" onPress={() => void setupConvergence()}><Text>Converge</Text></Button>
        <Button testID="setup-switch" onPress={() => void setupSwitching()}><Text>Switch</Text></Button>
        <Button testID="setup-perm-approval" onPress={() => void setupPermissions("approval")}><Text>PermA</Text></Button>
        <Button testID="setup-perm-auto" onPress={() => void setupPermissions("auto")}><Text>PermAuto</Text></Button>
        <Button testID="setup-perm-full" onPress={() => void setupPermissions("full")}><Text>PermFull</Text></Button>
        <Button testID="setup-mcp" onPress={() => void setupQuestion(true)}><Text>MCP</Text></Button>
        <Button testID="setup-question" onPress={() => void setupQuestion()}><Text>Question</Text></Button>
        <Button testID="setup-mq" onPress={() => void setupMultiQuestion()}><Text>MQ</Text></Button>
        <Button testID="setup-mq-two" onPress={() => void setupMultiQuestion({ withSecondCard: true })}><Text>MQ2</Text></Button>
        <Button testID="setup-mq-mcp" onPress={() => void setupMultiQuestion({ withMcpConstraint: true })}><Text>MQMcp</Text></Button>
        <Button testID="setup-mq-dedup" onPress={() => void setupMultiQuestion({ deferDispatch: true })}><Text>MQDedup</Text></Button>
        <Button testID="setup-mq-iso" onPress={() => void setupMultiQuestionIsolation()}><Text>MQIso</Text></Button>
        <Button
          testID="elsewhere-btn"
          onFocusIn={() => lastFocused.set("elsewhere")}
          onPress={() => lastFocused.set("elsewhere-pressed")}
        >
          <Text>Elsewhere</Text>
        </Button>

        <Button
          testID="select-thread-a"
          onPress={() => registry.selectEnvironmentProjectThread("env-a", "proj-a", "thread-a")}
        >
          <Text>SelA</Text>
        </Button>
        <Button
          testID="select-thread-a2"
          onPress={() => registry.selectEnvironmentProjectThread("env-a", "proj-a", "thread-a2")}
        >
          <Text>SelA2</Text>
        </Button>
        <Button
          testID="select-thread-b"
          onPress={() => registry.selectEnvironmentProjectThread("env-a", "proj-a", "thread-b")}
        >
          <Text>SelB</Text>
        </Button>
        <Button
          testID="select-env-b"
          onPress={() => registry.selectEnvironmentProjectThread("env-b", "proj-b", "thread-b")}
        >
          <Text>SelEnvB</Text>
        </Button>
        <Button
          testID="select-thread-full"
          onPress={() => registry.selectEnvironmentProjectThread("env-a", "proj-a", "thread-full")}
        >
          <Text>SelFull</Text>
        </Button>
        <Button
          testID="select-thread-mq"
          onPress={() => registry.selectEnvironmentProjectThread("env-a", "proj-a", "thread-mq")}
        >
          <Text>SelMQ</Text>
        </Button>
        <Button
          testID="reload-mq-a"
          onPress={() => reloadThreadDetail("env-a", "thread-a", "shared-mq")}
        >
          <Text>ReloadMQA</Text>
        </Button>

        <Button
          testID="resolve-req-1"
          onPress={() => resolveRequest("env-a", "thread-a", "req-1", "approved")}
        >
          <Text>Res1</Text>
        </Button>
        <Button
          testID="resolve-race-1"
          onPress={() => resolveRequest("env-a", "thread-parent", "req-race-1", "approved")}
        >
          <Text>ResRace</Text>
        </Button>
        <Button
          testID="resolve-child-1"
          onPress={() => resolveRequest("env-a", "thread-child", "req-child-1", "approved")}
        >
          <Text>ResChild</Text>
        </Button>
        <Button
          testID="resolve-q-1"
          onPress={() => resolveRequest("env-a", "thread-q", "q-1", "answered")}
        >
          <Text>ResQ</Text>
        </Button>
        <Button
          testID="resolve-mq-1"
          onPress={() => resolveRequest("env-a", "thread-mq", "mq-1", "answered")}
        >
          <Text>ResMQ1</Text>
        </Button>
        <Button
          testID="resolve-shared-mq-a"
          onPress={() => resolveRequest("env-a", "thread-a", "shared-mq", "answered")}
        >
          <Text>ResSharedMQA</Text>
        </Button>
        <Button
          testID="release-dedup"
          onPress={() => {
            const release = releaseDedup;
            releaseDedup = null;
            release?.();
          }}
        >
          <Text>RelDedup</Text>
        </Button>
        <Button
          testID="emit-delivery-fail-3"
          onPress={() => emitDeliveryFailure("thread-a", "req-3")}
        >
          <Text>Fail3</Text>
        </Button>
      </View>

      <Text testID="fixture-status">{status()}</Text>
      <Text testID="dedup-dispatch-count">{`dedupCalls:${dedupDispatchCount()}`}</Text>
      <Text testID="last-focused">{`focused:${lastFocused()}`}</Text>
      <ApprovalBar registry={registry} />
    </View>
  );
}

mount(ApprovalBarFixture);
