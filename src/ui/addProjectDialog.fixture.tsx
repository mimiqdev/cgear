import { computed, mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";

import type { ProjectShell, ThreadShell } from "../contracts";
import { ClientRegistry } from "../runtime";
import { Sidebar } from "./Sidebar";

function makeProject(id: string, title: string, workspaceRoot: string): ProjectShell {
  return {
    id,
    title,
    workspaceRoot,
    defaultModelSelection: null,
    createdAt: "2026-12-23T00:00:00Z",
    updatedAt: "2026-12-23T00:00:00Z",
    archivedAt: null,
  };
}

function makeThread(id: string, projectId: string, title: string): ThreadShell {
  return {
    id,
    projectId,
    title,
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default", options: [] },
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
    createdAt: "2026-12-23T00:00:00Z",
    updatedAt: "2026-12-23T00:00:00Z",
    archivedAt: null,
    workspace: { mode: "shared", backend: "git-worktree", rootPath: "/srv/work/app" },
  };
}

export function AddProjectDialogFixture() {
  const registry = new ClientRegistry();
  const status = signal("initializing");
  const openAddSignal = signal(0);

  const selectionSummary = computed(() => {
    const env = registry.activeEnvironmentId() ?? "none";
    const proj = registry.activeProjectId() ?? "none";
    const thr = registry.activeThreadId() ?? "none";
    return `sel:${env}:${proj}:${thr}`;
  });

  const setup = async () => {
    await registry.init();
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7371,
      useTls: false,
      code: "invite-alpha",
      deviceLabel: "Test",
    });
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7372,
      useTls: false,
      code: "invite-beta",
      deviceLabel: "Test",
    });

    const storeA = registry.getStore("env-alpha")!;
    storeA.connectionState.set("connected");
    storeA.projects.set([
      makeProject("proj-a1", "app", "/srv/work/app"),
      makeProject("proj-a2", "app", "/srv/personal/app"),
    ]);
    storeA.threads.set([
      makeThread("thr-a1", "proj-a1", "Alpha Work Thread"),
      makeThread("thr-a2", "proj-a2", "Alpha Personal Thread"),
    ]);

    const storeB = registry.getStore("env-beta")!;
    storeB.connectionState.set("connected");
    storeB.projects.set([makeProject("proj-b1", "app", "/beta/app")]);
    storeB.threads.set([makeThread("thr-b1", "proj-b1", "Beta App Thread")]);

    registry.selectEnvironmentProjectThread("env-alpha", "proj-a1", "thr-a1");
    status.set("ready");
  };

  void setup().catch((err) => {
    status.set(`error:${err instanceof Error ? err.message : String(err)}`);
  });

  const syncBetaScratch = () => {
    const storeB = registry.getStore("env-beta");
    if (storeB === null) return;
    if (!storeB.projects().some((p) => p.workspaceRoot.endsWith("/scratch/quick-notes"))) {
      storeB.projects.update((prev) => [
        ...prev,
        makeProject("proj-b-scratch", "Quick Notes", "/beta/data/scratch/quick-notes"),
      ]);
    }
  };

  const setBetaOffline = () => {
    registry.getStore("env-beta")?.connectionState.set("disconnected");
  };

  const setBetaOnline = () => {
    registry.getStore("env-beta")?.connectionState.set("connected");
  };

  return (
    <View class="h-screen w-screen flex-row bg-background text-foreground">
      <View class="w-[320px] h-full shrink-0">
        <Sidebar
          registry={registry}
          onOpenPairing={() => undefined}
          openAddProjectSignal={openAddSignal}
        />
      </View>
      <View class="flex-1 p-4 gap-2">
        <Text testID="fixture-status">{status()}</Text>
        <Text testID="fixture-selection">{selectionSummary()}</Text>
        <View class="flex-row flex-wrap gap-2">
          <Button
            testID="fixture-sync-beta-scratch"
            onPress={syncBetaScratch}
            class="rounded border border-border px-2 py-1"
          >
            <Text class="text-xs">Sync Beta Scratch</Text>
          </Button>
          <Button
            testID="fixture-beta-offline"
            onPress={setBetaOffline}
            class="rounded border border-border px-2 py-1"
          >
            <Text class="text-xs">Beta Offline</Text>
          </Button>
          <Button
            testID="fixture-beta-online"
            onPress={setBetaOnline}
            class="rounded border border-border px-2 py-1"
          >
            <Text class="text-xs">Beta Online</Text>
          </Button>
        </View>
      </View>
    </View>
  );
}

mount(() => <AddProjectDialogFixture />);
