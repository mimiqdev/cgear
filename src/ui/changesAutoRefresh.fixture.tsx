import { computed, mount, signal, Storage, Text, View } from "nsh";
import { Button } from "nsh/base";

import type {
  GitStatusSnapshot,
  ProjectShell,
  ThreadDetail,
  ThreadShell,
} from "../contracts";
import { ClientRegistry } from "../runtime";
import { ChangesTab } from "./ChangesTab";

const project: ProjectShell = {
  id: "proj-a",
  title: "Project A",
  workspaceRoot: "/tmp/changes-project",
  defaultModelSelection: null,
  createdAt: "2026-12-23T00:00:00Z",
  updatedAt: "2026-12-23T00:00:00Z",
  archivedAt: null,
};

function makeThread(id: string): ThreadShell {
  return {
    id,
    projectId: "proj-a",
    title: `Thread ${id}`,
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default" },
    runtimeMode: "full-access",
    interactionMode: "default",
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    status: "idle",
    activeRunId: null,
    latestRunId: "run-1",
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount: 0,
    lastError: null,
    latestMessagePreview: null,
    createdAt: "2026-12-23T00:00:00Z",
    updatedAt: "2026-12-23T00:00:00Z",
    archivedAt: null,
    workspace: { mode: "shared", backend: "git-worktree", rootPath: "/tmp/changes-project" },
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

function ChangesAutoRefreshFixture() {
  const registry = new ClientRegistry();
  const ready = signal(false);
  const envId = signal<string | null>(null);
  const panelOpen = signal(true);
  const changedCount = signal(0);
  const holdRevision = signal(0);

  let armedStatusHolds = 0;
  const heldStatusResolvers: Array<() => void> = [];

  const activeInfo = computed(() => {
    holdRevision();
    const tid = registry.activeThreadId() ?? "none";
    return `${ready() ? "ready" : "idle"}:${tid}:changed=${changedCount()}:hold=${armedStatusHolds}/${heldStatusResolvers.length}`;
  });

  const setup = async () => {
    await Storage.clear();
    const saved = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7531,
      useTls: false,
      code: "pair-changes",
      deviceLabel: "Changes Fixture",
    });
    envId.set(saved.environmentId);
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
    const threads = [makeThread("t-a"), makeThread("t-b")];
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
    registry.selectEnvironmentProjectThread(saved.environmentId, "proj-a", "t-a");
    ready.set(true);
  };

  const selectThread = (tid: string) => {
    const eid = envId();
    if (eid === null) return;
    registry.selectEnvironmentProjectThread(eid, "proj-a", tid);
  };

  const origFetchVcsStatus = registry.fetchVcsStatus.bind(registry);
  registry.fetchVcsStatus = async (environmentId, threadId, signal): Promise<GitStatusSnapshot> => {
    const result = await origFetchVcsStatus(environmentId, threadId, signal);
    if (armedStatusHolds > 0) {
      armedStatusHolds -= 1;
      return await new Promise<GitStatusSnapshot>((resolve) => {
        heldStatusResolvers.push(() => {
          holdRevision.update((value) => value + 1);
          resolve(result);
        });
        holdRevision.update((value) => value + 1);
      });
    }
    return result;
  };

  const armStatusHold = () => {
    armedStatusHolds += 1;
    holdRevision.update((value) => value + 1);
  };

  const resolveHeldStatus = () => {
    const resolve = heldStatusResolvers.shift();
    if (resolve !== undefined) resolve();
  };

  return (
    <View class="flex-1 bg-background p-2 gap-2" style={{ height: 780 }}>
      <View class="flex-row flex-wrap items-center gap-1">
        <Button testID="fix-setup" onPress={() => void setup()}>
          <Text class="text-xs">Setup</Text>
        </Button>
        <Button testID="fix-thread-a" onPress={() => selectThread("t-a")}>
          <Text class="text-xs">Thread A</Text>
        </Button>
        <Button testID="fix-switch-later" onPress={() => { setTimeout(() => selectThread("t-b"), 500); }}>
          Switch later
        </Button>
        <Button testID="fix-thread-b" onPress={() => selectThread("t-b")}>
          <Text class="text-xs">Thread B</Text>
        </Button>
        <Button
          testID="fix-toggle-panel"
          onPress={() => panelOpen.update((open) => !open)}
        >
          <Text class="text-xs">Toggle Panel</Text>
        </Button>
        <Button testID="fix-hold-status" onPress={armStatusHold}>
          <Text class="text-xs">Hold Status</Text>
        </Button>
        <Button testID="fix-resolve-later" onPress={() => { setTimeout(resolveHeldStatus, 500); }}>
          Resolve later
        </Button>
        <Button testID="fix-resolve-status" onPress={resolveHeldStatus}>
          <Text class="text-xs">Resolve Status</Text>
        </Button>
      </View>

      <Text testID="fix-active" class="text-xs font-mono text-muted-foreground">
        {activeInfo()}
      </Text>

      <View class="flex-1 min-h-0 border border-border rounded-md">
        <If when={panelOpen()}>
          <ChangesTab
            registry={registry}
            onChangedFileCount={(count) => changedCount.set(count)}
          />
        </If>
        <If when={!panelOpen()}>
          <View class="flex-1 items-center justify-center">
            <Text testID="fix-panel-hidden" class="text-xs text-muted-foreground">
              Panel hidden
            </Text>
          </View>
        </If>
      </View>
    </View>
  );
}

mount(ChangesAutoRefreshFixture);
