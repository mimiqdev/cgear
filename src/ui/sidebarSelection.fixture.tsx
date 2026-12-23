import { computed, mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";

import type { ProjectShell, ThreadShell } from "../contracts";
import { ClientRegistry } from "../runtime";
import { Sidebar } from "./Sidebar";
import type { WebStorageLike } from "./sidebarOrganization";

const backingData = new Map<string, string>();
const memoryStorage: WebStorageLike = {
  getItem: (key) => backingData.get(key) ?? null,
  setItem: (key, value) => {
    backingData.set(key, value);
  },
  removeItem: (key) => {
    backingData.delete(key);
  },
};

function makeProject(
  id: string,
  title: string,
  workspaceRoot: string,
  createdAt: string,
): ProjectShell {
  return {
    id,
    title,
    workspaceRoot,
    defaultModelSelection: null,
    createdAt,
    updatedAt: createdAt,
    archivedAt: null,
  };
}

function makeThread(
  id: string,
  projectId: string,
  title: string,
  updatedAt: string,
  overrides: Partial<ThreadShell> = {},
): ThreadShell {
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
    createdAt: updatedAt,
    updatedAt,
    archivedAt: null,
    workspace: { mode: "shared", backend: "git-worktree", rootPath: "/srv/work/app" },
    ...overrides,
  };
}

export function SidebarSelectionFixture() {
  const registry = new ClientRegistry();
  const status = signal("initializing");
  const sidebarWidth = signal(280);
  const copiedText = signal("");
  const deferNextDelete = signal(false);
  const pendingDeleteCount = signal(0);
  const releaseQueue: Array<() => void> = [];

  const originalDispatch = registry.dispatchCommand.bind(registry);
  registry.dispatchCommand = async (envId, command) => {
    if (command.type === "threadDelete" && deferNextDelete()) {
      deferNextDelete.set(false);
      await new Promise<void>((resolve) => {
        releaseQueue.push(resolve);
        pendingDeleteCount.set(releaseQueue.length);
      });
    }
    return originalDispatch(envId, command);
  };

  const releasePendingDelete = () => {
    const next = releaseQueue.shift();
    pendingDeleteCount.set(releaseQueue.length);
    next?.();
  };

  const selectionSummary = computed(() => {
    const env = registry.activeEnvironmentId() ?? "none";
    const proj = registry.activeProjectId() ?? "none";
    const thr = registry.activeThreadId() ?? "none";
    return `active:${env}:${proj}:${thr}`;
  });

  const setup = async () => {
    (globalThis as { navigator?: { clipboard?: { writeText: (t: string) => Promise<void> } } }).navigator = {
      ...(globalThis as { navigator?: object }).navigator,
      clipboard: {
        writeText: async (text: string) => {
          copiedText.set(text);
        },
      },
    };

    await registry.init();
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7391,
      useTls: false,
      code: "invite-alpha",
      deviceLabel: "Test",
    });
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7392,
      useTls: false,
      code: "invite-beta",
      deviceLabel: "Test",
    });

    const storeA = registry.getStore("env-alpha")!;
    storeA.connectionState.set("connected");
    storeA.projects.set([
      makeProject("proj-a-work", "Work", "/srv/work/app", "2026-12-10T00:00:00Z"),
      makeProject("proj-a-docs", "Docs", "/srv/docs", "2026-12-09T00:00:00Z"),
    ]);
    storeA.threads.set([
      makeThread("shared-thr", "proj-a-work", "Alpha Shared", "2026-12-23T10:00:00Z"),
      makeThread("thr-a2", "proj-a-work", "Alpha Second", "2026-12-23T09:00:00Z", {
        status: "running",
      }),
      makeThread("thr-docs", "proj-a-docs", "Docs Thread", "2026-12-23T08:00:00Z"),
    ]);

    const storeB = registry.getStore("env-beta")!;
    storeB.connectionState.set("connected");
    storeB.projects.set([
      makeProject("proj-b-work", "Work", "/srv/work/app", "2026-12-11T00:00:00Z"),
    ]);
    storeB.threads.set([
      makeThread("shared-thr", "proj-b-work", "Beta Shared", "2026-12-23T11:00:00Z"),
      makeThread("thr-b2", "proj-b-work", "Beta Second", "2026-12-23T07:00:00Z"),
    ]);

    registry.selectEnvironmentProjectThread("env-alpha", "proj-a-work", "shared-thr");
    status.set("ready");
  };

  void setup().catch((err) => {
    status.set(`error:${err instanceof Error ? err.message : String(err)}`);
  });

  return (
    <View class="h-screen w-screen flex-row bg-background text-foreground">
      <View class="h-full shrink-0" style={{ width: sidebarWidth() }}>
        <Sidebar
          registry={registry}
          onOpenPairing={() => undefined}
          organizationStorage={memoryStorage}
        />
      </View>
      <View class="flex-1 p-4 gap-2">
        <Text testID="fixture-status">{status()}</Text>
        <Text testID="fixture-active">{selectionSummary()}</Text>
        <Text testID="fixture-copied">{`copied:${copiedText()}`}</Text>
        <Text testID="fixture-pending-deletes">{`pending-deletes:${pendingDeleteCount()}`}</Text>
        <View class="flex-row gap-2">
          <Button
            testID="fixture-defer-delete"
            onPress={() => deferNextDelete.set(true)}
            class="rounded border border-border px-2 py-1"
          >
            <Text class="text-xs">Defer Delete</Text>
          </Button>
          <Button
            testID="fixture-release-delete"
            onPress={releasePendingDelete}
            class="rounded border border-border px-2 py-1"
          >
            <Text class="text-xs">Release Delete</Text>
          </Button>
          <Button
            testID="fixture-width-280"
            onPress={() => sidebarWidth.set(280)}
            class="rounded border border-border px-2 py-1"
          >
            <Text class="text-xs">280</Text>
          </Button>
          <Button
            testID="fixture-width-320"
            onPress={() => sidebarWidth.set(320)}
            class="rounded border border-border px-2 py-1"
          >
            <Text class="text-xs">320</Text>
          </Button>
        </View>
      </View>
    </View>
  );
}

mount(() => <SidebarSelectionFixture />);
