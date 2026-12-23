import { cleanup, computed, mount, signal, Storage, Text, View } from "nsh";
import { Button, Input } from "nsh/base";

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

const PORT = 7431;

const project: ProjectShell = {
  id: "proj-term",
  title: "Terminal Fixture Project",
  workspaceRoot: "/tmp/cgear-terminal-fixture",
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
      rootPath: "/tmp/cgear-terminal-fixture",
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

export function TerminalTabFixture() {
  const registry = new ClientRegistry();
  const storage = createMemoryStorage();
  const ready = signal(false);
  const mounted = signal(true);
  const focusAnchor = signal(false);
  const log = signal<string[]>([]);
  const inputLog = signal<string[]>([]);
  const openedLinks = signal<string[]>([]);
  const openedFiles = signal<string[]>([]);
  const globalWithOpen = globalThis as {
    open?: (url: string, target?: string, features?: string) => unknown;
  };
  const previousOpen = globalWithOpen.open;
  const recordExternalOpen = (url: string) => {
    openedLinks.update((list) => [...list, url]);
    return {};
  };
  globalWithOpen.open = recordExternalOpen;
  cleanup(() => {
    if (globalWithOpen.open === recordExternalOpen) {
      globalWithOpen.open = previousOpen;
    }
  });
  const recordOpenFile = (path: string, line?: number) => {
    openedFiles.update((list) => [...list, line === undefined ? path : `${path}:${line}`]);
  };
  let environmentId: string | null = null;
  let envBId: string | null = null;

  const sessionsByKey = new Map<string, TerminalSessionInfo[]>();
  const countersByKey = new Map<string, number>();

  const record = (entry: string) => {
    log.update((list) => [...list.slice(-80), entry]);
  };
  const scopedKey = (env: string, tid: string) => `${env}:${tid}`;

  const setup = async () => {
    await Storage.clear();
    const saved = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: PORT,
      useTls: false,
      code: "terminal-fixture",
      deviceLabel: "Terminal Fixture",
    });
    environmentId = saved.environmentId;
    const internalConnections = (
      registry as unknown as {
        connections?: Map<
          string,
          { supervisor: { stop: (opts?: { preserveStoreState?: boolean }) => Promise<void> } }
        >;
      }
    ).connections;
    await internalConnections
      ?.get(saved.environmentId)
      ?.supervisor.stop({ preserveStoreState: true });
    const store = registry.getStore(saved.environmentId)!;
    store.connectionState.set("connected");
    const threads = [makeThread("t-a", "Terminal Thread A"), makeThread("t-b", "Terminal Thread B")];
    store.applyShellMessage({
      type: "snapshot",
      seq: 10,
      projects: [project],
      threads,
    });
    for (const thread of threads) {
      store.applyThreadMessage(thread.id, {
        type: "snapshot",
        seq: 2,
        detail: makeDetail(thread),
      });
    }
    const savedB = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7432,
      useTls: false,
      code: "terminal-fixture-b",
      deviceLabel: "Terminal Fixture B",
    });
    envBId = savedB.environmentId;
    const internalConnectionsB = (
      registry as unknown as {
        connections?: Map<
          string,
          { supervisor: { stop: (opts?: { preserveStoreState?: boolean }) => Promise<void> } }
        >;
      }
    ).connections;
    await internalConnectionsB
      ?.get(savedB.environmentId)
      ?.supervisor.stop({ preserveStoreState: true });
    const storeB = registry.getStore(savedB.environmentId)!;
    storeB.connectionState.set("connected");
    const threadB = makeThread("t-env-b", "Terminal Env B Thread");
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
    registry.selectEnvironmentProjectThread(saved.environmentId, project.id, "t-a");
    ready.set(true);
  };

  const sessionsFor = (env: string, tid: string): TerminalSessionInfo[] => {
    const key = scopedKey(env, tid);
    const existing = sessionsByKey.get(key);
    if (existing !== undefined) return existing;
    const created: TerminalSessionInfo[] = [];
    sessionsByKey.set(key, created);
    return created;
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
      cwd: `/tmp/cgear-terminal-fixture/${tid}`,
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

  const currentStore = () => {
    const env = registry.activeEnvironmentId();
    return env === null ? null : registry.getStore(env);
  };
  const emit = (terminalId: string, data: string) => {
    const store = currentStore();
    const previous = store?.getTerminalBuffer(terminalId);
    store?.applyTerminalOutput({
      type: "terminalOutput", terminalId, data, sessionGeneration: previous?.sessionGeneration ?? terminalId,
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
  const selectEnvB = () => {
    if (envBId === null) return;
    registry.selectEnvironmentProjectThread(envBId, project.id, "t-env-b");
  };

  const draftA = computed(() => {
    registry.draftRevision();
    return environmentId === null ? "" : registry.getDraft(environmentId, "t-a");
  });
  const draftThreadB = computed(() => {
    registry.draftRevision();
    return environmentId === null ? "" : registry.getDraft(environmentId, "t-b");
  });
  const draftEnvB = computed(() => {
    registry.draftRevision();
    return envBId === null ? "" : registry.getDraft(envBId, "t-env-b");
  });

  return (
    <View class="flex-1 bg-background p-2 gap-2" style={{ height: 720 }}>
      <View class="flex-row flex-wrap items-center gap-1">
        <Button testID="fix-setup" onPress={() => void setup()}>
          <Text class="text-xs">Setup</Text>
        </Button>
        <Button testID="fix-thread-a" onPress={() => selectThread("t-a")}>
          <Text class="text-xs">Thread A</Text>
        </Button>
        <Button testID="fix-thread-b" onPress={() => selectThread("t-b")}>
          <Text class="text-xs">Thread B</Text>
        </Button>
        <Button testID="fix-env-b" onPress={selectEnvB}>
          <Text class="text-xs">Env B</Text>
        </Button>
        <Button testID="fix-disconnect" onPress={() => currentStore()?.connectionState.set("reconnecting")}>Disconnect</Button>
        <Button testID="fix-server-restart" onPress={() => {
          sessionsByKey.clear();
          currentStore()?.connectionState.set("connected");
        }}>Reconnect</Button>
        <Button testID="fix-clear" onPress={() => currentStore()?.applyTerminalOutput({
          type: "terminalOutput", terminalId: "term-1", sessionGeneration: "cleared",
          sequence: 0, replace: true, data: "",
        })}>Clear replay</Button>
        <Button testID="fix-observe" onPress={() => currentStore()?.sessionScopes.set(["terminal:read"])}>Observe</Button>
        <Button testID="fix-no-pty" onPress={() => currentStore()?.sessionScopes.set(["orchestration:read"])}>No access</Button>
        <Button testID="fix-fail-save" onPress={() => {
          const original = registry.setDraft.bind(registry);
          registry.setDraft = async (env, tid, text) => {
            registry.setDraft = original;
            await original(env, tid, text);
            throw new Error("Simulated storage failure after draft publication");
          };
        }}>Fail next save</Button>
        <Button testID="fix-seed-draft-a" onPress={() => {
          if (environmentId !== null) {
            void registry.setDraft(environmentId, "t-a", "Existing A draft\n  keep spacing");
          }
        }}>
          <Text class="text-xs">Seed draft A</Text>
        </Button>
        <Button testID="fix-seed-draft-b" onPress={() => {
          if (environmentId !== null) {
            void registry.setDraft(environmentId, "t-b", "Thread B draft untouched");
          }
        }}>
          <Text class="text-xs">Seed draft B</Text>
        </Button>
        <Button testID="fix-seed-draft-env-b" onPress={() => {
          if (envBId !== null) {
            void registry.setDraft(envBId, "t-env-b", "Env B draft");
          }
        }}>
          <Text class="text-xs">Seed draft Env B</Text>
        </Button>
        <Button testID="fix-context-lines-1" onPress={() =>
          emit("term-1", "alpha one\r\nbravo `tick` two\r\ngamma three\r\nsecret unselected\r\n")
        }>
          <Text class="text-xs">Context lines 1</Text>
        </Button>
        <Button testID="fix-context-lines-2" onPress={() =>
          emit("term-2", "pane two line one\r\npane two line two\r\n")
        }>
          <Text class="text-xs">Context lines 2</Text>
        </Button>
        <Button testID="fix-find-output-1" onPress={() =>
          emit(
            "term-1",
            "first needle appears\r\ncontext alpha\r\nthird NEEDLE here\r\ncontext beta\r\nfifth needle again\r\ncontext tail\r\n",
          )
        }>
          <Text class="text-xs">Find output 1</Text>
        </Button>
        <Button testID="fix-find-more" onPress={() =>
          emit("term-1", "seventh needle after refresh\r\n")
        }>
          <Text class="text-xs">More find output</Text>
        </Button>
        <Button testID="fix-find-output-2" onPress={() =>
          emit("term-2", "pane two needle marker\r\n")
        }>
          <Text class="text-xs">Find output 2</Text>
        </Button>
        <Button testID="fix-find-links" onPress={() =>
          emit(
            "term-1",
            "fetch https://example.com/docs?q=1. and src/app.ts:42\r\ncontext needle line with src/ui/TerminalTab.tsx:120:8\r\nunsafe /etc/passwd:1 ../secret.ts:7 javascript:alert(1)\r\n",
          )
        }>
          <Text class="text-xs">Find links</Text>
        </Button>
        <Button testID="fix-find-links-more" onPress={() =>
          emit(
            "term-1",
            "later https://example.com/later?x=1 and src/next.ts:9\r\n",
          )
        }>
          <Text class="text-xs">More find links</Text>
        </Button>
        <Button testID="fix-remount" onPress={() => mounted.update((value) => !value)}>
          <Text class="text-xs">Remount</Text>
        </Button>
        <Button
          testID="fix-focus-anchor"
          onPress={() => focusAnchor.update((value) => !value)}
        >
          <Text class="text-xs">Focus anchor</Text>
        </Button>
        <Button
          testID="fix-output-basic"
          onPress={() =>
            emit("term-1", "hello \x1b[31mred\x1b[0m \x1b[32mgreen\x1b[0m\r\n")
          }
        >
          <Text class="text-xs">Basic output</Text>
        </Button>
        <Button
          testID="fix-output-append"
          onPress={() => emit("term-1", "second line\r\n")}
        >
          <Text class="text-xs">Append output</Text>
        </Button>
        <Button
          testID="fix-output-alt-enter"
          onPress={() => emit("term-1", "\x1b[?1049h\x1b[2J\x1b[HALT SCREEN")}
        >
          <Text class="text-xs">Alt enter</Text>
        </Button>
        <Button
          testID="fix-output-alt-exit"
          onPress={() => emit("term-1", "\x1b[?1049l")}
        >
          <Text class="text-xs">Alt exit</Text>
        </Button>
        <Button
          testID="fix-output-bracketed-paste"
          onPress={() => emit("term-1", "\x1b[?2004h")}
        >
          <Text class="text-xs">Bracketed paste mode</Text>
        </Button>
        <Button testID="fix-output-exit" onPress={() => emitExit("term-1", 7)}>
          <Text class="text-xs">Exit</Text>
        </Button>
        <Button
          testID="fix-emit-1"
          onPress={() => emit("term-1", "Pane 1 output\r\n")}
        >
          <Text class="text-xs">Emit 1</Text>
        </Button>
        <Button
          testID="fix-emit-2"
          onPress={() => emit("term-2", "Pane 2 output\r\n")}
        >
          <Text class="text-xs">Emit 2</Text>
        </Button>
        <Button
          testID="fix-emit-3"
          onPress={() => emit("term-3", "Pane 3 output\r\n")}
        >
          <Text class="text-xs">Emit 3</Text>
        </Button>
        <Button
          testID="fix-emit-4"
          onPress={() => emit("term-4", "Pane 4 output\r\n")}
        >
          <Text class="text-xs">Emit 4</Text>
        </Button>
      </View>

      <Button testID="fix-device-query" onPress={() => emit("term-1", "device query\x1b[6n")}>
        <Text>Device query</Text>
      </Button>
      <Text testID="fix-log" class="text-[10px] font-mono text-muted-foreground">
        {log().join(" || ")}
      </Text>
      <Text testID="fix-inputs" class="text-[10px] font-mono text-muted-foreground">
        {inputLog().join(" || ")}
      </Text>
      <View class="flex-row flex-wrap gap-2">
        <Text testID="fix-draft-a" class="text-[10px] font-mono text-muted-foreground">
          {draftA()}
        </Text>
        <Text testID="fix-draft-b" class="text-[10px] font-mono text-muted-foreground">
          {draftThreadB()}
        </Text>
        <Text testID="fix-draft-env-b" class="text-[10px] font-mono text-muted-foreground">
          {draftEnvB()}
        </Text>
        <Text testID="fix-opened-links" class="text-[10px] font-mono text-muted-foreground">
          {openedLinks().join(" || ")}
        </Text>
        <Text testID="fix-opened-files" class="text-[10px] font-mono text-muted-foreground">
          {openedFiles().join(" || ")}
        </Text>
      </View>

      <If when={focusAnchor()}>
        <Input
          testID="fix-focus-anchor-input"
          value=""
          onChange={() => {}}
          accessibilityLabel="Focus anchor"
          autoFocus
          class="h-6 w-24 opacity-0"
        />
      </If>

      <View class="flex-1 min-h-0 rounded-md border border-border">
        <If when={ready() && mounted()}>
          <TerminalTab
            registry={registry}
            storage={storage}
            onOpenFile={recordOpenFile}
          />
        </If>
      </View>
    </View>
  );
}

mount(TerminalTabFixture);
