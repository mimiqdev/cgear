import { computed, mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";

import type { EnvironmentDescriptor, ProjectShell, ThreadShell } from "../contracts";
import { ClientRegistry } from "../runtime";
import { ChatHeader } from "./ChatHeader";

const envDescriptor: EnvironmentDescriptor = {
  environmentId: "env-local",
  name: "Local Host",
  version: "0.1.0",
  protocolVersion: 1,
  listenAddr: "127.0.0.1:7340",
  requiresPairing: true,
  providers: [],
};

const projectA: ProjectShell = {
  id: "proj-1",
  title: "Project A",
  workspaceRoot: "/work/a",
  defaultModelSelection: null,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  archivedAt: null,
};

const projectB: ProjectShell = {
  id: "proj-2",
  title: "Project B",
  workspaceRoot: "/work/b",
  defaultModelSelection: null,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  archivedAt: null,
};

function makeThread(id: string, projectId: string, title: string, rootPath: string): ThreadShell {
  return {
    id,
    projectId,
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
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    archivedAt: null,
    workspace: { mode: "shared", backend: "git-worktree", rootPath },
  };
}

export function ProjectScriptEditorFixture() {
  const registry = new ClientRegistry();
  const status = signal("initializing");
  const switchOnSave = signal(false);
  const events = signal<string[]>([]);
  const threadSummary = computed(() => {
    const env = registry.activeEnvironmentId() ?? "none";
    const proj = registry.activeProjectId() ?? "none";
    const thread = registry.activeThreadId() ?? "none";
    return `${env}:${proj}:${thread}`;
  });

  const setup = async () => {
    await registry.init();
    const saved = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7340,
      useTls: false,
      code: "full",
      deviceLabel: "Fixture",
    });
    const store = registry.getStore(saved.environmentId);
    if (store === null) throw new Error("missing environment store");
    store.connectionState.set("connected");
    store.projects.set([projectA, projectB]);
    store.threads.set([
      makeThread("t-a", projectA.id, "Thread A", "/work/a"),
      makeThread("t-b", projectB.id, "Thread B", "/work/b"),
    ]);
    registry.selectEnvironmentProjectThread(saved.environmentId, projectA.id, "t-a");
    status.set("ready");
  };

  void setup().catch((error) => {
    status.set(`error:${error instanceof Error ? error.message : String(error)}`);
  });

  const originalSave = registry.saveProjectScripts.bind(registry);
  registry.saveProjectScripts = async (environmentId, threadId, request) => {
    if (switchOnSave()) {
      switchOnSave.set(false);
      const pending = originalSave(environmentId, threadId, request);
      registry.selectThread("t-b");
      events.update((list) => [...list, "switched-during-save"]);
      return pending;
    }
    return originalSave(environmentId, threadId, request);
  };

  const switchTo = (projectId: string, threadId: string) => {
    const envId = registry.activeEnvironmentId();
    if (envId === null) return;
    registry.selectEnvironmentProjectThread(envId, projectId, threadId);
    events.update((list) => [...list, `switch:${threadId}`]);
  };

  return (
    <View class="h-screen w-screen bg-background text-foreground p-2 gap-2">
      <Text testID="fixture-status">{status()}</Text>
      <Text testID="fixture-thread">{threadSummary()}</Text>
      <Text testID="fixture-events">{events().join(",")}</Text>
      <View class="flex-row flex-wrap items-center gap-2">
        <Button testID="fixture-preview-connected" onPress={() => {
          const store = registry.getStore("env-local")!;
          store.connectionState.set("connected");
          store.sessionScopes.set(["orchestration:read", "orchestration:operate", "preview:operate"]);
        }}>
          <Text class="text-xs">Connect preview</Text>
        </Button>
        <Button testID="fixture-switch-a" onPress={() => switchTo(projectA.id, "t-a")}>
          <Text class="text-xs">Switch A</Text>
        </Button>
        <Button testID="fixture-switch-b" onPress={() => switchTo(projectB.id, "t-b")}>
          <Text class="text-xs">Switch B</Text>
        </Button>
        <Button testID="fixture-arm-switch-on-save" onPress={() => switchOnSave.set(true)}>
          <Text class="text-xs">Switch on save</Text>
        </Button>
      </View>
      <ChatHeader registry={registry} onOpenTerminal={id => events.update(list => [...list, `terminal:${id}`])} onOpenScriptPreview={() => { throw new Error("Editing must not launch Preview"); }} />
    </View>
  );
}

mount(ProjectScriptEditorFixture);
