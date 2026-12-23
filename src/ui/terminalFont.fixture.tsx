import { mount, signal, Storage, Text, View } from "nsh";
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
import { TERMINAL_FONT_SIZE_STORAGE_KEY } from "./terminalFont";

const PORT = 7551;
const BASE = `http://127.0.0.1:${PORT}`;

const project: ProjectShell = {
  id: "proj-font",
  title: "Terminal Font Fixture Project",
  workspaceRoot: "/tmp/cgear-terminal-font-fixture",
  defaultModelSelection: null,
  createdAt: "2026-12-24T00:00:00Z",
  updatedAt: "2026-12-24T00:00:00Z",
  archivedAt: null,
};

function makeThread(id: string): ThreadShell {
  return {
    id,
    projectId: project.id,
    title: "Terminal Font Thread",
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
      rootPath: "/tmp/cgear-terminal-font-fixture",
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

export function TerminalFontFixture() {
  const registry = new ClientRegistry();
  const ready = signal(false);
  const mounted = signal(true);
  const log = signal<string[]>([]);
  const inputLog = signal<string[]>([]);
  const fontStorageRaw = signal<string | null>(null);
  const failStorageGet = signal(false);
  const failStorageSet = signal(false);

  const storageData = new Map<string, string>();
  const record = (entry: string) => {
    log.update((list) => [...list.slice(-80), entry]);
  };
  const refreshFontStorageRaw = () => {
    fontStorageRaw.set(storageData.get(TERMINAL_FONT_SIZE_STORAGE_KEY) ?? null);
  };
  const storage: TerminalStorageLike = {
    getItem: (key) => {
      if (failStorageGet()) throw new Error("Simulated storage read failure");
      return storageData.get(key) ?? null;
    },
    setItem: (key, value) => {
      if (failStorageSet()) throw new Error("Simulated storage write failure");
      storageData.set(key, value);
      if (key === TERMINAL_FONT_SIZE_STORAGE_KEY) refreshFontStorageRaw();
    },
    removeItem: (key) => {
      if (failStorageSet()) throw new Error("Simulated storage write failure");
      storageData.delete(key);
      if (key === TERMINAL_FONT_SIZE_STORAGE_KEY) refreshFontStorageRaw();
    },
  };
  const seedFontRaw = (raw: string | null) => {
    if (raw === null) {
      storageData.delete(TERMINAL_FONT_SIZE_STORAGE_KEY);
    } else {
      storageData.set(TERMINAL_FONT_SIZE_STORAGE_KEY, raw);
    }
    refreshFontStorageRaw();
  };

  const sessions: TerminalSessionInfo[] = [];
  let terminalCounter = 0;

  registry.listTerminals = async (env, tid, abortSignal) => {
    record(`list|${env}|${tid}`);
    if (abortSignal?.aborted === true) throw new Error("aborted");
    return sessions.map((entry) => ({ ...entry }));
  };
  registry.createTerminal = async (
    env,
    tid,
    request: TerminalCreateRequest,
  ): Promise<TerminalSessionInfo> => {
    const next = ++terminalCounter;
    const id = `term-${next}` as TerminalId;
    const info: TerminalSessionInfo = {
      id,
      threadId: tid,
      cwd: `/tmp/cgear-terminal-font-fixture/${tid}`,
      shell: "/bin/bash",
      cols: request.cols,
      rows: request.rows,
      running: true,
      createdAt: `2026-12-24T00:00:${String(next).padStart(2, "0")}Z`,
    };
    sessions.push(info);
    record(`create|${env}|${tid}|${id}|${request.cols}x${request.rows}`);
    return { ...info };
  };
  registry.deleteTerminal = async (env, tid, terminalId) => {
    record(`delete|${env}|${tid}|${terminalId}`);
    const index = sessions.findIndex((entry) => entry.id === terminalId);
    if (index >= 0) sessions.splice(index, 1);
    return { ok: true };
  };
  registry.attachTerminal = async () => undefined;
  registry.detachTerminal = async () => undefined;
  registry.sendTerminalInput = async (env, terminalId, data) => {
    record(`input|${env}|${terminalId}|${JSON.stringify(data)}`);
    inputLog.update((list) => [...list.slice(-80), `${terminalId}:${JSON.stringify(data)}`]);
  };
  registry.resizeTerminal = async (env, terminalId, cols, rows) => {
    record(`resize|${env}|${terminalId}|${cols}x${rows}`);
    for (const entry of sessions) {
      if (entry.id === terminalId) {
        entry.cols = cols;
        entry.rows = rows;
      }
    }
  };
  registry.clearTerminalHistory = async (env, tid, terminalId, generation) => {
    record(`clear|${env}|${tid}|${terminalId}|${generation}`);
    return { ok: true };
  };
  registry.restartTerminal = async (env, tid, terminalId, generation) => {
    record(`restart|${env}|${tid}|${terminalId}|${generation}`);
    const info = sessions.find((entry) => entry.id === terminalId);
    return { ...(info ?? { id: terminalId, threadId: tid, cwd: "", shell: "", cols: 80, rows: 24, running: true, createdAt: "2026-12-24T00:00:00Z" }) };
  };

  const store = () => {
    const env = registry.activeEnvironmentId();
    return env === null ? null : registry.getStore(env);
  };
  const emit = (terminalId: string, data: string) => {
    const activeStore = store();
    const previous = activeStore?.getTerminalBuffer(terminalId);
    activeStore?.applyTerminalOutput({
      type: "terminalOutput",
      terminalId: terminalId as TerminalId,
      data,
      sessionGeneration: previous?.sessionGeneration ?? terminalId,
      sequence: (previous?.sequence ?? 0) + new TextEncoder().encode(data).length,
      replace: !previous,
    });
  };
  const emitExit = (terminalId: string, code: number) => {
    store()?.applyTerminalExit(terminalId as TerminalId, code);
  };

  const setup = async () => {
    await Storage.clear();
    const saved = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: PORT,
      useTls: false,
      code: "terminal-font-fixture",
      deviceLabel: "Terminal Font Fixture",
    });
    const internalConnections = (
      registry as unknown as {
        connections?: Map<
          string,
          { supervisor: { stop: (options?: { preserveStoreState?: boolean }) => Promise<void> } }
        >;
      }
    ).connections;
    await internalConnections
      ?.get(saved.environmentId)
      ?.supervisor.stop({ preserveStoreState: true });
    const activeStore = registry.getStore(saved.environmentId)!;
    activeStore.connectionState.set("connected");
    const thread = makeThread("t-font");
    activeStore.applyShellMessage({
      type: "snapshot",
      seq: 10,
      projects: [project],
      threads: [thread],
    });
    activeStore.applyThreadMessage(thread.id, {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(thread),
    });
    registry.selectEnvironmentProjectThread(saved.environmentId, project.id, thread.id);
    ready.set(true);
  };

  return (
    <View class="h-full min-h-0 flex-col bg-background">
      <View class="shrink-0 flex-row flex-wrap items-center gap-1 p-1">
        <Button testID="fix-setup" onPress={() => void setup()}>
          <Text class="text-xs">Setup</Text>
        </Button>
        <Button testID="fix-remount" onPress={() => mounted.update((value) => !value)}>
          <Text class="text-xs">Remount</Text>
        </Button>
        <Button testID="fix-output" onPress={() => emit("term-1", "fontmarker alpha\r\nsecond line\r\n")}>
          <Text class="text-xs">Output</Text>
        </Button>
        <Button testID="fix-output-color" onPress={() => emit("term-1", "\x1b[32mgreen fontline\x1b[0m\r\n")}>
          <Text class="text-xs">Color output</Text>
        </Button>
        <Button testID="fix-exit" onPress={() => emitExit("term-1", 4)}>
          <Text class="text-xs">Exit</Text>
        </Button>
        <Button testID="fix-observe" onPress={() => store()?.sessionScopes.set(["terminal:read"])}>
          <Text class="text-xs">Observe</Text>
        </Button>
        <Button testID="fix-operate" onPress={() => store()?.sessionScopes.set(["orchestration:read", "orchestration:operate"])}>
          <Text class="text-xs">Operate</Text>
        </Button>
        <Button testID="fix-seed-font-corrupt" onPress={() => seedFontRaw("{bad")}>
          <Text class="text-xs">Seed corrupt font</Text>
        </Button>
        <Button testID="fix-seed-font-high" onPress={() => seedFontRaw("999")}>
          <Text class="text-xs">Seed high font</Text>
        </Button>
        <Button testID="fix-seed-font-low" onPress={() => seedFontRaw("0")}>
          <Text class="text-xs">Seed low font</Text>
        </Button>
        <Button testID="fix-clear-font-pref" onPress={() => seedFontRaw(null)}>
          <Text class="text-xs">Clear font pref</Text>
        </Button>
        <Button testID="fix-fail-font-writes" onPress={() => failStorageSet.update((value) => !value)}>
          <Text class="text-xs">Fail writes</Text>
        </Button>
        <Button testID="fix-fail-font-reads" onPress={() => failStorageGet.update((value) => !value)}>
          <Text class="text-xs">Fail reads</Text>
        </Button>
      </View>
      <Text testID="fix-log" class="truncate px-1 text-[10px] font-mono text-muted-foreground">
        {log().slice(-16).join(" || ")}
      </Text>
      <Text testID="fix-inputs" class="truncate px-1 text-[10px] font-mono text-muted-foreground">
        {inputLog().slice(-16).join(" || ")}
      </Text>
      <Text testID="fix-font-storage" class="truncate px-1 text-[10px] font-mono text-muted-foreground">
        {`${fontStorageRaw() ?? "none"}|writes:${failStorageSet() ? "fail" : "ok"}|reads:${failStorageGet() ? "fail" : "ok"}`}
      </Text>
      <View class="flex-1 min-h-0">
        <If when={ready() && mounted()}>
          <TerminalTab registry={registry} storage={storage} />
        </If>
      </View>
    </View>
  );
}

mount(TerminalFontFixture);
