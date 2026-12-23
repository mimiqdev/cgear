import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";

import type { ProjectId, ThreadDetail, ThreadId, ThreadShell } from "../contracts";
import { ClientRegistry } from "../runtime";
import { Workspace } from "./Workspace";
import {
  RIGHT_PANEL_OPEN_STORAGE_KEY,
  RIGHT_PANEL_SURFACES_STORAGE_KEY,
  RIGHT_PANEL_WIDTH_STORAGE_KEY,
  rightPanelContextKey,
  SIDEBAR_OPEN_STORAGE_KEY,
  SIDEBAR_WIDTH_STORAGE_KEY,
  type WebStorageLike,
} from "./workspaceLayout";

const A09_PROJ_ID = "proj-a09" as ProjectId;
const A09_THREAD_A = "thr-a09-a" as ThreadId;
const A09_THREAD_B = "thr-a09-b" as ThreadId;
const A09_SUB_A = "thr-a09-sub-a" as ThreadId;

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

function makeThreadShell(
  id: ThreadId,
  title: string,
  options?: {
    status?: ThreadShell["status"];
    activeRunId?: string | null;
    parentThreadId?: ThreadId | null;
    relationshipToParent?: ThreadShell["lineage"]["relationshipToParent"];
    pendingRequestCount?: number;
  },
): ThreadShell {
  const now = "2026-12-23T12:00:00Z";
  return {
    id,
    projectId: A09_PROJ_ID,
    title,
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default", options: [] },
    runtimeMode: "approval-required",
    interactionMode: "default",
    lineage: {
      parentThreadId: options?.parentThreadId ?? null,
      relationshipToParent: options?.relationshipToParent ?? null,
      rootThreadId: options?.parentThreadId ?? id,
    },
    status: options?.status ?? "idle",
    activeRunId: options?.activeRunId ?? null,
    latestRunId: options?.activeRunId ?? "r-1",
    activeProviderThreadId: null,
    pendingRequestCount: options?.pendingRequestCount ?? 0,
    itemCount: 1,
    lastError: null,
    latestMessagePreview: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
  };
}

function makeDetail(thread: ThreadShell, withPendingApproval = false): ThreadDetail {
  const now = "2026-12-23T12:00:00Z";
  return {
    thread,
    runs: [
      {
        id: thread.activeRunId ?? "r-1",
        threadId: thread.id,
        ordinal: 1,
        status: thread.status === "running" ? "running" : "completed",
        providerInstanceId: "pi",
        modelSelection: { instanceId: "pi", model: "default", options: [] },
        runtimeMode: "approval-required",
        interactionMode: "default",
        createdBy: "user",
        creationSource: "client",
        requestedAt: now,
        startedAt: now,
        completedAt: thread.status === "running" ? null : now,
        error: null,
      },
    ],
    items: [
      {
        type: "assistant_message",
        id: `${thread.id}-msg-1`,
        threadId: thread.id,
        runId: thread.activeRunId ?? "r-1",
        text: `Fixture message in ${thread.title}.`,
        streaming: false,
        createdAt: now,
        updatedAt: now,
      },
    ],
    pendingRequests: withPendingApproval
      ? [
          {
            id: "req-a09-1",
            threadId: thread.id,
            runId: thread.activeRunId ?? "r-1",
            kind: "command",
            prompt: "Run unit checks",
            reason: "Verify layout before committing",
            toolName: "shell",
            input: { command: "nsh test" },
            status: "pending",
            createdAt: now,
            resolvedAt: null,
          },
        ]
      : [],
    delegatedTasks: [],
    checkpoints: [],
    hasEarlierItems: false,
    totalItemCount: 1,
    earliestLoadedItemId: `${thread.id}-msg-1`,
    seq: 2,
  };
}

export function WorkspaceLayoutFixture() {
  const registry = new ClientRegistry();
  const storage = createInMemoryStorage();
  const viewportWidth = signal<number | null>(1440);
  const ready = signal(false);
  const mounted = signal(true);
  const storageSnapshot = signal("");
  const lastInterruptCount = signal(0);

  const refreshStorageSnapshot = () => {
    storageSnapshot.set(
      JSON.stringify({
        sidebarWidth: storage.getItem(SIDEBAR_WIDTH_STORAGE_KEY),
        sidebarOpen: storage.getItem(SIDEBAR_OPEN_STORAGE_KEY),
        rightPanelWidth: storage.getItem(RIGHT_PANEL_WIDTH_STORAGE_KEY),
        rightPanelOpen: storage.getItem(RIGHT_PANEL_OPEN_STORAGE_KEY),
        rightPanelSurfaces: storage.getItem(RIGHT_PANEL_SURFACES_STORAGE_KEY),
      }),
    );
  };

  const seed = async (initialWidth: number) => {
    viewportWidth.set(initialWidth);
    const saved = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7379,
      useTls: false,
      code: "invite-a09",
      deviceLabel: "A09 Fixture",
    });
    const store = registry.getStore(saved.environmentId);
    if (store === null || store === undefined) return;
    const shellA = makeThreadShell(A09_THREAD_A, "Layout Thread A", {
      status: "running",
      activeRunId: "r-run-a",
      pendingRequestCount: 1,
    });
    const shellB = makeThreadShell(A09_THREAD_B, "Layout Thread B");
    const subA = makeThreadShell(A09_SUB_A, "Subagent Alpha", {
      parentThreadId: A09_THREAD_A,
      relationshipToParent: "subagent",
    });
    store.applyShellMessage({
      type: "snapshot",
      seq: 2,
      projects: [
        {
          id: A09_PROJ_ID,
          title: "Layout Lab",
          workspaceRoot: "/tmp/a09-lab",
          defaultModelSelection: null,
          createdAt: "2026-12-23T12:00:00Z",
          updatedAt: "2026-12-23T12:00:00Z",
          archivedAt: null,
        },
      ],
      threads: [shellA, shellB, subA],
    });
    store.applyThreadMessage(A09_THREAD_A, {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(shellA, true),
    });
    store.applyThreadMessage(A09_THREAD_B, {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(shellB, false),
    });
    store.applyThreadMessage(A09_SUB_A, {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(subA, false),
    });
    registry.selectEnvironmentProjectThread(saved.environmentId, A09_PROJ_ID, A09_THREAD_A);
    const origDispatch = registry.dispatchCommand.bind(registry);
    registry.dispatchCommand = async (envId, command) => {
      if (command.type === "runInterrupt") {
        lastInterruptCount.update((c) => c + 1);
      }
      return origDispatch(envId, command);
    };
    ready.set(true);
    refreshStorageSnapshot();
  };

  return (
    <View class="flex-1 flex-col bg-background text-foreground">
      <View class="shrink-0 flex-row flex-wrap items-center gap-1 border-b border-border px-2 py-1">
        <Button testID="a09-init-1440" onPress={() => void seed(1440)}>
          <Text class="text-xs">Init1440</Text>
        </Button>
        <Button testID="a09-init-390" onPress={() => void seed(390)}>
          <Text class="text-xs">Init390</Text>
        </Button>
        <Each of={[1440, 1024, 768, 390]}>
          {(w) => (
            <Button testID={`a09-vw-${w()}`} onPress={() => viewportWidth.set(w())}>
              <Text class="text-xs">{`${w()}`}</Text>
            </Button>
          )}
        </Each>
        <Button
          testID="a09-switch-b"
          onPress={() => registry.activeThreadId.set(A09_THREAD_B)}
        >
          <Text class="text-xs">ThreadB</Text>
        </Button>
        <Button
          testID="a09-switch-a"
          onPress={() => registry.activeThreadId.set(A09_THREAD_A)}
        >
          <Text class="text-xs">ThreadA</Text>
        </Button>
        <Button
          testID="a09-remount"
          onPress={() => {
            mounted.set(false);
            queueMicrotask(() => {
              mounted.set(true);
              refreshStorageSnapshot();
            });
          }}
        >
          <Text class="text-xs">Remount</Text>
        </Button>
        <Button
          testID="a09-seed-tabs"
          onPress={() => {
            const seededState = {
              surfaces: [
                { id: "changes", kind: "changes" },
                { id: "files", kind: "files" },
                { id: "peers", kind: "peers" },
              ],
              activeSurfaceId: "peers",
              closedSurfaces: [{ id: "terminal", kind: "terminal" }],
            };
            storage.setItem(
              RIGHT_PANEL_SURFACES_STORAGE_KEY,
              JSON.stringify({
                byContext: {
                  [rightPanelContextKey("env-a09", "thr-a09-a")]: seededState,
                  [rightPanelContextKey("env-a09", "thr-a09-b")]: seededState,
                },
              }),
            );
            refreshStorageSnapshot();
          }}
        >
          <Text class="text-xs">SeedTabs</Text>
        </Button>
        <Button testID="a09-read-storage" onPress={refreshStorageSnapshot}>
          <Text class="text-xs">Read</Text>
        </Button>
        <Text testID="a09-status" class="text-[10px]">
          {`${ready() ? "ready" : "idle"}:${viewportWidth()}:int=${lastInterruptCount()}`}
        </Text>
        <Text testID="a09-storage" class="text-[10px]">
          {storageSnapshot()}
        </Text>
      </View>

      <If when={ready() && mounted()}>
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

mount(WorkspaceLayoutFixture);
