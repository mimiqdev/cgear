import { computed, mount, signal, Storage, Text, View } from "nsh";
import { Button } from "nsh/base";

import type {
  ProjectShell,
  TerminalCreateRequest,
  TerminalId,
  TerminalSessionInfo,
  ThreadDetail,
  ThreadShell,
} from "../contracts";
import { ClientRegistry } from "../runtime";
import { TerminalTab } from "./TerminalTab";
import type { TerminalStorageLike } from "./terminalPanes";

const PORT_A = 7541;
const PORT_B = 7542;
const BASE_A = `http://127.0.0.1:${PORT_A}`;
const BASE_B = `http://127.0.0.1:${PORT_B}`;

const project: ProjectShell = {
  id: "proj-mobile",
  title: "Mobile Terminal Fixture Project",
  workspaceRoot: "/tmp/cgear-mobile-terminal-fixture",
  defaultModelSelection: null,
  createdAt: "2026-12-24T00:00:00Z",
  updatedAt: "2026-12-24T00:00:00Z",
  archivedAt: null,
};

function makeThread(id: string, title: string): ThreadShell {
  return {
    id,
    projectId: project.id,
    title,
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default" },
    runtimeMode: "full-access",
    interactionMode: "default",
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    status: "idle",
    activeRunId: null,
    latestRunId: null,
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount: 0,
    lastError: null,
    latestMessagePreview: null,
    createdAt: "2026-12-24T00:00:00Z",
    updatedAt: "2026-12-24T00:00:00Z",
    archivedAt: null,
    workspace: {
      mode: "shared",
      backend: "git-worktree",
      rootPath: "/tmp/cgear-mobile-terminal-fixture",
    },
  };
}

function makeDetail(thread: ThreadShell): ThreadDetail {
  return {
    thread,
    runs: [],
    items: [],
    pendingRequests: [],
    delegatedTasks: [],
    checkpoints: [],
    seq: 2,
  };
}

function makeNetwork() {
  const descriptorA = {
    environmentId: "env-mobile-a",
    name: "Linux Mobile Host",
    version: "0.1.0",
    protocolVersion: 1,
    listenAddr: `127.0.0.1:${PORT_A}`,
    requiresPairing: true,
    providers: [],
  };
  const descriptorB = {
    environmentId: "env-mobile-b",
    name: "MacBook Mobile Host",
    version: "0.1.0",
    protocolVersion: 1,
    listenAddr: `127.0.0.1:${PORT_B}`,
    requiresPairing: true,
    providers: [],
  };
  return {
    [`POST ${BASE_A}/api/pairing/exchange`]: () => ({
      status: 200,
      body: {
        sessionId: "sess-mobile-a",
        accessToken: "fixture-token",
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: descriptorA,
      },
    }),
    [`POST ${BASE_A}/api/ws-ticket`]: () => ({
      status: 401,
      body: { code: "unauthorized", message: "no ws in fixture", retryable: false },
    }),
    [`POST ${BASE_B}/api/pairing/exchange`]: () => ({
      status: 200,
      body: {
        sessionId: "sess-mobile-b",
        accessToken: "fixture-token",
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: descriptorB,
      },
    }),
    [`POST ${BASE_B}/api/ws-ticket`]: () => ({
      status: 401,
      body: { code: "unauthorized", message: "no ws in fixture", retryable: false },
    }),
  };
}

function createMemoryStorage(): TerminalStorageLike {
  const data = new Map<string, string>();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

export function TerminalMobileKeysFixture() {
  const registry = new ClientRegistry();
  const storage = createMemoryStorage();
  const ready = signal(false);
  const mounted = signal(true);
  const log = signal<string[]>([]);
  const inputLog = signal<string[]>([]);
  let environmentId: string | null = null;
  let envBId: string | null = null;

  const sessionsByKey = new Map<string, TerminalSessionInfo[]>();
  const countersByKey = new Map<string, number>();
  const scopedKey = (env: string, tid: string) => `${env}:${tid}`;
  const record = (entry: string) => {
    log.update((list) => [...list.slice(-80), entry]);
  };

  registry.listTerminals = async (env, tid, abortSignal) => {
    record(`list|${env}|${tid}`);
    if (abortSignal?.aborted === true) throw new Error("aborted");
    return sessionsFor(env, tid).map((entry) => ({ ...entry }));
  };
  registry.createTerminal = async (
    env,
    tid,
    request: TerminalCreateRequest,
  ): Promise<TerminalSessionInfo> => {
    const key = scopedKey(env, tid);
    const next = (countersByKey.get(key) ?? 0) + 1;
    countersByKey.set(key, next);
    const id = `term-${next}` as TerminalId;
    const info: TerminalSessionInfo = {
      id,
      threadId: tid,
      cwd: `/tmp/cgear-mobile-terminal-fixture/${tid}`,
      shell: "/bin/bash",
      cols: request.cols,
      rows: request.rows,
      running: true,
      createdAt: `2026-12-24T00:00:${String(next).padStart(2, "0")}Z`,
    };
    sessionsFor(env, tid).push(info);
    record(`create|${env}|${tid}|${id}|${request.cols}x${request.rows}`);
    return { ...info };
  };
  registry.deleteTerminal = async (env, tid, terminalId) => {
    record(`delete|${env}|${tid}|${terminalId}`);
    const list = sessionsFor(env, tid);
    const index = list.findIndex((entry) => entry.id === terminalId);
    if (index >= 0) list.splice(index, 1);
    return { ok: true };
  };
  registry.attachTerminal = async (env, tid, terminalId) => {
    record(`attach|${env}|${tid}|${terminalId}`);
  };
  registry.detachTerminal = async (env, terminalId) => {
    record(`detach|${env}|${terminalId}`);
  };
  registry.sendTerminalInput = async (env, terminalId, data) => {
    record(`input|${env}|${terminalId}|${JSON.stringify(data)}`);
    inputLog.update((list) => [...list.slice(-80), `${terminalId}:${JSON.stringify(data)}`]);
  };
  registry.resizeTerminal = async (env, terminalId, cols, rows) => {
    record(`resize|${env}|${terminalId}|${cols}x${rows}`);
    for (const list of sessionsByKey.values()) {
      for (const entry of list) {
        if (entry.id === terminalId) {
          entry.cols = cols;
          entry.rows = rows;
        }
      }
    }
  };
  registry.clearTerminalHistory = async (env, tid, terminalId, sessionGeneration) => {
    record(`clear|${env}|${tid}|${terminalId}|${sessionGeneration}`);
    const store = registry.getStore(env) ?? currentStore();
    store?.applyTerminalOutput({
      type: "terminalOutput",
      terminalId,
      sessionGeneration: `${sessionGeneration}:cleared`,
      sequence: 0,
      replace: true,
      data: "",
    });
    return { ok: true };
  };

  function sessionsFor(env: string, tid: string): TerminalSessionInfo[] {
    const key = scopedKey(env, tid);
    const existing = sessionsByKey.get(key);
    if (existing !== undefined) return existing;
    const created: TerminalSessionInfo[] = [];
    sessionsByKey.set(key, created);
    return created;
  }

  const currentStore = () => {
    const env = registry.activeEnvironmentId();
    return env === null ? null : registry.getStore(env);
  };

  const setup = async () => {
    await Storage.clear();
    const savedA = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: PORT_A,
      useTls: false,
      code: "mobile-fixture-a",
      deviceLabel: "Mobile Fixture A",
    });
    environmentId = savedA.environmentId;
    const internalA = (
      registry as unknown as {
        connections?: Map<
          string,
          { supervisor: { stop: (opts?: { preserveStoreState?: boolean }) => Promise<void> } }
        >;
      }
    ).connections;
    await internalA
      ?.get(savedA.environmentId)
      ?.supervisor.stop({ preserveStoreState: true });
    const storeA = registry.getStore(savedA.environmentId)!;
    storeA.connectionState.set("connected");
    const threadsA = [makeThread("t-a", "Mobile Thread A"), makeThread("t-b", "Mobile Thread B")];
    storeA.applyShellMessage({
      type: "snapshot",
      seq: 10,
      projects: [project],
      threads: threadsA,
    });
    for (const thread of threadsA) {
      storeA.applyThreadMessage(thread.id, {
        type: "snapshot",
        seq: 2,
        detail: makeDetail(thread),
      });
    }

    const savedB = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: PORT_B,
      useTls: false,
      code: "mobile-fixture-b",
      deviceLabel: "Mobile Fixture B",
    });
    envBId = savedB.environmentId;
    const internalB = (
      registry as unknown as {
        connections?: Map<
          string,
          { supervisor: { stop: (opts?: { preserveStoreState?: boolean }) => Promise<void> } }
        >;
      }
    ).connections;
    await internalB
      ?.get(savedB.environmentId)
      ?.supervisor.stop({ preserveStoreState: true });
    const storeB = registry.getStore(savedB.environmentId)!;
    storeB.connectionState.set("connected");
    const threadB = makeThread("t-env-b", "Mac Env Thread");
    storeB.applyShellMessage({
      type: "snapshot",
      seq: 5,
      projects: [project],
      threads: [threadB],
    });
    storeB.applyThreadMessage(threadB.id, {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(threadB),
    });

    registry.selectEnvironmentProjectThread(savedA.environmentId, project.id, "t-a");
    ready.set(true);
  };

  const emit = (terminalId: string, data: string) => {
    const store = currentStore();
    const previous = store?.getTerminalBuffer(terminalId);
    store?.applyTerminalOutput({
      type: "terminalOutput",
      terminalId: terminalId as TerminalId,
      data,
      sessionGeneration: previous?.sessionGeneration ?? terminalId,
      sequence: (previous?.sequence ?? 0) + new TextEncoder().encode(data).length,
      replace: !previous,
    });
  };
  const emitExit = (terminalId: string, code: number) => {
    currentStore()?.applyTerminalExit(terminalId as TerminalId, code);
  };
  const selectThread = (tid: string) => {
    if (environmentId === null) return;
    registry.selectEnvironmentProjectThread(environmentId, project.id, tid);
  };
  const selectEnvA = () => {
    if (environmentId === null) return;
    registry.selectEnvironmentProjectThread(environmentId, project.id, "t-a");
  };
  const selectEnvB = () => {
    if (envBId === null) return;
    registry.selectEnvironmentProjectThread(envBId, project.id, "t-env-b");
  };
  const activeDraft = computed(() => {
    registry.draftRevision();
    const env = registry.activeEnvironmentId();
    const tid = registry.activeThreadId();
    return env === null || tid === null ? "" : registry.getDraft(env, tid);
  });

  return (
    <View class="h-full min-h-0 flex-col bg-background">
      <View class="shrink-0 flex-row flex-wrap items-center gap-1 p-1">
        <Button testID="fix-setup" onPress={() => void setup()}>
          <Text class="text-xs">Setup</Text>
        </Button>
        <Button testID="fix-thread-a" onPress={() => selectThread("t-a")}>
          <Text class="text-xs">Thread A</Text>
        </Button>
        <Button testID="fix-thread-b" onPress={() => selectThread("t-b")}>
          <Text class="text-xs">Thread B</Text>
        </Button>
        <Button testID="fix-env-a" onPress={selectEnvA}>
          <Text class="text-xs">Env A</Text>
        </Button>
        <Button testID="fix-env-b" onPress={selectEnvB}>
          <Text class="text-xs">Env B</Text>
        </Button>
        <Button testID="fix-output-1" onPress={() => emit("term-1", "pane one ready\r\n")}>
          <Text class="text-xs">Output 1</Text>
        </Button>
        <Button testID="fix-output-2" onPress={() => emit("term-2", "pane two ready\r\n")}>
          <Text class="text-xs">Output 2</Text>
        </Button>
        <Button
          testID="fix-find-output-1"
          onPress={() =>
            emit(
              "term-1",
              "first needle appears\r\ncontext alpha\r\nthird NEEDLE here\r\ncontext beta\r\nfifth needle again\r\ncontext tail\r\n",
            )
          }
        >
          <Text class="text-xs">Find output</Text>
        </Button>
        <Button testID="fix-query-cursor" onPress={() => emit("term-1", "\u001b[6n")}>
          <Text class="text-xs">Cursor query</Text>
        </Button>
        <Button testID="fix-exit-1" onPress={() => emitExit("term-1", 5)}>
          <Text class="text-xs">Exit 1</Text>
        </Button>
        <Button testID="fix-exit-2" onPress={() => emitExit("term-2", 6)}>
          <Text class="text-xs">Exit 2</Text>
        </Button>
        <Button
          testID="fix-observe"
          onPress={() => currentStore()?.sessionScopes.set(["terminal:read"])}
        >
          <Text class="text-xs">Observe</Text>
        </Button>
        <Button
          testID="fix-operate"
          onPress={() =>
            currentStore()?.sessionScopes.set(["orchestration:read", "orchestration:operate"])
          }
        >
          <Text class="text-xs">Operate</Text>
        </Button>
        <Button
          testID="fix-no-access"
          onPress={() => currentStore()?.sessionScopes.set(["orchestration:read"])}
        >
          <Text class="text-xs">No access</Text>
        </Button>
        <Button testID="fix-remount" onPress={() => mounted.update((value) => !value)}>
          <Text class="text-xs">Remount</Text>
        </Button>
      </View>
      <Text
        testID="fix-log"
        style={{ numberOfLines: 1 }}
        class="truncate px-1 text-[10px] font-mono text-muted-foreground"
      >
        {log().slice(-12).join(" || ")}
      </Text>
      <Text
        testID="fix-inputs"
        style={{ numberOfLines: 1 }}
        class="truncate px-1 text-[10px] font-mono text-muted-foreground"
      >
        {inputLog().slice(-12).join(" || ")}
      </Text>
      <Text
        testID="fix-draft-a"
        style={{ numberOfLines: 1 }}
        class="truncate px-1 text-[10px] font-mono text-muted-foreground"
      >
        {activeDraft()}
      </Text>
      <View class="flex-1 min-h-0">
        <If when={ready() && mounted()}>
          <TerminalTab registry={registry} storage={storage} />
        </If>
      </View>
    </View>
  );
}

mount(TerminalMobileKeysFixture);
