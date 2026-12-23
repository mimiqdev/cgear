import { computed, mount, signal, Storage, Text, View } from "nsh";
import { Button } from "nsh/base";

import type {
  ProjectShell,
  ThreadDetail,
  ThreadShell,
} from "../contracts";
import { ClientRegistry } from "../runtime";
import { ChangesTab } from "./ChangesTab";

const projectA: ProjectShell = {
  id: "proj-a",
  title: "Commit Files A",
  workspaceRoot: "/tmp/commit-files-a",
  defaultModelSelection: null,
  createdAt: "2026-12-23T00:00:00Z",
  updatedAt: "2026-12-23T00:00:00Z",
  archivedAt: null,
};

const projectB: ProjectShell = {
  id: "proj-b",
  title: "Commit Files B",
  workspaceRoot: "/tmp/commit-files-b",
  defaultModelSelection: null,
  createdAt: "2026-12-23T00:00:00Z",
  updatedAt: "2026-12-23T00:00:00Z",
  archivedAt: null,
};

function makeThread(id: string, projectId: string, rootPath: string): ThreadShell {
  return {
    id,
    projectId,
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
    workspace: { mode: "shared", backend: "git-worktree", rootPath },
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

function CommitFileSelectionFixture() {
  const registry = new ClientRegistry();
  const ready = signal(false);
  const envAId = signal<string | null>(null);
  const envBId = signal<string | null>(null);

  const activeInfo = computed(() => {
    const env = registry.activeEnvironmentId() ?? "none";
    const tid = registry.activeThreadId() ?? "none";
    return `${ready() ? "ready" : "idle"}:${env}:${tid}`;
  });

  const setup = async () => {
    await Storage.clear();
    const savedA = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7341,
      useTls: false,
      code: "pair-commit-files-a",
      deviceLabel: "Commit Files A",
    });
    const savedB = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7342,
      useTls: false,
      code: "pair-commit-files-b",
      deviceLabel: "Commit Files B",
    });
    envAId.set(savedA.environmentId);
    envBId.set(savedB.environmentId);
    const internalConnections = (
      registry as unknown as {
        connections?: Map<
          string,
          { supervisor: { stop: (opts?: { preserveStoreState?: boolean }) => Promise<void> } }
        >;
      }
    ).connections;
    await internalConnections
      ?.get(savedA.environmentId)
      ?.supervisor.stop({ preserveStoreState: true });
    await internalConnections
      ?.get(savedB.environmentId)
      ?.supervisor.stop({ preserveStoreState: true });

    const storeA = registry.getStore(savedA.environmentId)!;
    storeA.connectionState.set("connected");
    const threadsA = [
      makeThread("t-a", "proj-a", "/tmp/commit-files-a"),
      makeThread("t-b", "proj-a", "/tmp/commit-files-a"),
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
        detail: makeDetail(thread),
      });
    }

    const storeB = registry.getStore(savedB.environmentId)!;
    storeB.connectionState.set("connected");
    const threadB = makeThread("t-env-b", "proj-b", "/tmp/commit-files-b");
    storeB.applyShellMessage({
      type: "snapshot",
      seq: 5,
      projects: [projectB],
      threads: [threadB],
    });
    storeB.applyThreadMessage(threadB.id, {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(threadB),
    });

    registry.selectEnvironmentProjectThread(
      savedA.environmentId,
      "proj-a",
      "t-a",
    );
    ready.set(true);
  };

  const selectThreadA = (threadId: string) => {
    const env = envAId();
    if (env === null) return;
    registry.selectEnvironmentProjectThread(env, "proj-a", threadId);
  };

  const selectEnvA = () => selectThreadA("t-a");

  const selectEnvB = () => {
    const env = envBId();
    if (env === null) return;
    registry.selectEnvironmentProjectThread(env, "proj-b", "t-env-b");
  };

  return (
    <View class="flex-1 bg-background p-2 gap-2" style={{ height: 880 }}>
      <View class="flex-row flex-wrap items-center gap-1">
        <Button testID="fix-setup" onPress={() => void setup()}>
          <Text class="text-xs">Setup</Text>
        </Button>
        <Button testID="fix-thread-a" onPress={() => selectThreadA("t-a")}>
          <Text class="text-xs">Thread A</Text>
        </Button>
        <Button testID="fix-thread-b" onPress={() => selectThreadA("t-b")}>
          <Text class="text-xs">Thread B</Text>
        </Button>
        <Button testID="fix-env-a" onPress={selectEnvA}>
          <Text class="text-xs">Env A</Text>
        </Button>
        <Button testID="fix-env-b" onPress={selectEnvB}>
          <Text class="text-xs">Env B</Text>
        </Button>
      </View>
      <Text testID="fix-active" class="text-xs font-mono text-muted-foreground">
        {activeInfo()}
      </Text>
      <View class="flex-1 min-h-0 border border-border rounded-md">
        <ChangesTab registry={registry} />
      </View>
    </View>
  );
}

mount(CommitFileSelectionFixture);
