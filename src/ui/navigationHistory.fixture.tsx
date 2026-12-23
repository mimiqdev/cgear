import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";

import type { EnvironmentId, ProjectId, ThreadDetail, ThreadId, ThreadShell } from "../contracts";
import { ClientRegistry } from "../runtime";
import { Workspace } from "./Workspace";
import type { WebStorageLike } from "./workspaceLayout";

const ENV_A = "env-nav-a" as EnvironmentId;
const ENV_B = "env-nav-b" as EnvironmentId;
const PROJ_A = "proj-nav-a" as ProjectId;
const PROJ_B = "proj-nav-b" as ProjectId;
const PROJ_B2 = "proj-nav-b2" as ProjectId;
const THR_A1 = "thr-nav-a1" as ThreadId;
const THR_A2 = "thr-nav-a2" as ThreadId;
const THR_B1 = "thr-nav-b1" as ThreadId;

function createInMemoryStorage(): WebStorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

function makeThreadShell(id: ThreadId, projectId: ProjectId, title: string): ThreadShell {
  const now = "2026-12-23T12:00:00Z";
  return {
    id,
    projectId,
    title,
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default", options: [] },
    runtimeMode: "approval-required",
    interactionMode: "default",
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: id,
    },
    status: "idle",
    activeRunId: null,
    latestRunId: "r-1",
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount: 1,
    lastError: null,
    latestMessagePreview: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
  };
}

function makeDetail(thread: ThreadShell): ThreadDetail {
  const now = "2026-12-23T12:00:00Z";
  return {
    thread,
    runs: [
      {
        id: "r-1",
        threadId: thread.id,
        ordinal: 1,
        status: "completed",
        providerInstanceId: "pi",
        modelSelection: { instanceId: "pi", model: "default", options: [] },
        runtimeMode: "approval-required",
        interactionMode: "default",
        createdBy: "user",
        creationSource: "client",
        requestedAt: now,
        startedAt: now,
        completedAt: now,
        error: null,
      },
    ],
    items: [
      {
        type: "assistant_message",
        id: `${thread.id}-msg-1`,
        threadId: thread.id,
        runId: "r-1",
        text: `Message in ${thread.title}.`,
        streaming: false,
        createdAt: now,
        updatedAt: now,
      },
    ],
    pendingRequests: [],
    delegatedTasks: [],
    checkpoints: [],
    hasEarlierItems: false,
    totalItemCount: 1,
    earliestLoadedItemId: `${thread.id}-msg-1`,
    seq: 2,
  };
}

export function NavigationHistoryFixture() {
  const registry = new ClientRegistry();
  const storage = createInMemoryStorage();
  const viewportWidth = signal<number | null>(1440);
  const ready = signal(false);

  const seed = async (initialWidth: number) => {
    viewportWidth.set(initialWidth);
    const savedA = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7381,
      useTls: false,
      code: "invite-a",
      deviceLabel: "Nav Fixture A",
    });
    const savedB = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7382,
      useTls: false,
      code: "invite-b",
      deviceLabel: "Nav Fixture B",
    });
    const storeA = registry.getStore(savedA.environmentId);
    const storeB = registry.getStore(savedB.environmentId);
    if (!storeA || !storeB) return;

    const a1 = makeThreadShell(THR_A1, PROJ_A, "Alpha Thread 1");
    const a2 = makeThreadShell(THR_A2, PROJ_A, "Alpha Thread 2");
    const b1 = makeThreadShell(THR_B1, PROJ_B, "Beta Thread 1");

    storeA.applyShellMessage({
      type: "snapshot",
      seq: 2,
      projects: [
        {
          id: PROJ_A,
          title: "Alpha Project",
          workspaceRoot: "/tmp/nav-a",
          defaultModelSelection: null,
          createdAt: "2026-12-23T12:00:00Z",
          updatedAt: "2026-12-23T12:00:00Z",
          archivedAt: null,
        },
      ],
      threads: [a1, a2],
    });
    storeB.applyShellMessage({
      type: "snapshot",
      seq: 2,
      projects: [
        {
          id: PROJ_B,
          title: "Beta Project",
          workspaceRoot: "/tmp/nav-b",
          defaultModelSelection: null,
          createdAt: "2026-12-23T12:00:00Z",
          updatedAt: "2026-12-23T12:00:00Z",
          archivedAt: null,
        },
        {
          id: PROJ_B2,
          title: "Beta Project 2",
          workspaceRoot: "/tmp/nav-b2",
          defaultModelSelection: null,
          createdAt: "2026-12-23T12:00:00Z",
          updatedAt: "2026-12-23T12:00:00Z",
          archivedAt: null,
        },
      ],
      threads: [b1],
    });

    storeA.applyThreadMessage(THR_A1, { type: "snapshot", seq: 2, detail: makeDetail(a1) });
    storeA.applyThreadMessage(THR_A2, { type: "snapshot", seq: 2, detail: makeDetail(a2) });
    storeB.applyThreadMessage(THR_B1, { type: "snapshot", seq: 2, detail: makeDetail(b1) });

    registry.selectEnvironmentProjectThread(ENV_A, PROJ_A, THR_A1);
    registry.selectEnvironmentProjectThread(ENV_A, PROJ_A, THR_A2);
    registry.selectEnvironmentProjectThread(ENV_B, PROJ_B, THR_B1);
    ready.set(true);
  };

  const deleteA2 = () => {
    registry.getStore(ENV_A)?.applyShellMessage({
      type: "threadRemoved",
      seq: 3,
      threadId: THR_A2,
    });
  };

  const switchToEmptyProjectB2 = () => {
    registry.selectEnvironmentProjectThread(ENV_B, PROJ_B2, null);
  };

  const switchToEmptyProjectA = () => {
    registry.selectEnvironmentProjectThread(ENV_A, PROJ_A, null);
  };

  return (
    <View class="flex-1 flex-col bg-background text-foreground">
      <View class="shrink-0 flex-row flex-wrap items-center gap-1 border-b border-border px-2 py-1">
        <Button testID="nav-init-1440" onPress={() => void seed(1440)}>
          <Text class="text-xs">Init1440</Text>
        </Button>
        <Button testID="nav-init-390" onPress={() => void seed(390)}>
          <Text class="text-xs">Init390</Text>
        </Button>
        <Button testID="nav-delete-a2" onPress={deleteA2}>
          <Text class="text-xs">DeleteA2</Text>
        </Button>
        <Button testID="nav-switch-b2-null" onPress={switchToEmptyProjectB2}>
          <Text class="text-xs">B2Null</Text>
        </Button>
        <Button testID="nav-switch-a-null" onPress={switchToEmptyProjectA}>
          <Text class="text-xs">ANull</Text>
        </Button>
        <Text testID="nav-status" class="text-[10px]">
          {`${registry.activeEnvironmentId() ?? "none"}:${registry.activeProjectId() ?? "none"}:${registry.activeThreadId() ?? "none"}:back=${registry.canGoBack()}:fwd=${registry.canGoForward()}:skip=${registry.lastNavigationEvent()?.skipped ?? 0}`}
        </Text>
      </View>

      <If when={ready()}>
        <View class="flex-1 min-h-0">
          <Workspace
            registry={registry}
            storage={storage}
            viewportWidthOverride={viewportWidth}
          />
        </View>
      </If>
    </View>
  );
}

mount(NavigationHistoryFixture);
