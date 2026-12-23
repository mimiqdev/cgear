import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";

import type { ProjectId, ThreadDetail, ThreadId, ThreadShell } from "../contracts";
import { ClientRegistry } from "../runtime";
import { RightPanel } from "./RightPanel";
import { RIGHT_PANEL_SURFACES_STORAGE_KEY, type WebStorageLike } from "./workspaceLayout";

const A75_ENV_ID = "env-a75";
const A75_PROJ_ID = "proj-a75" as ProjectId;
const A75_THREAD_A = "thr-a75-a" as ThreadId;
const A75_THREAD_B = "thr-a75-b" as ThreadId;
const A75_SUB_A = "thr-a75-sub" as ThreadId;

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
  options?: { parentThreadId?: ThreadId | null; relationshipToParent?: ThreadShell["lineage"]["relationshipToParent"] },
): ThreadShell {
  const now = "2026-12-24T12:00:00Z";
  return {
    id,
    projectId: A75_PROJ_ID,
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
    status: "idle",
    activeRunId: null,
    latestRunId: "r-a75",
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
  const now = "2026-12-24T12:00:00Z";
  return {
    thread,
    runs: [
      {
        id: "r-a75",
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
        runId: "r-a75",
        text: `Fixture message in ${thread.title}.`,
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

const ENVIRONMENT_DESCRIPTOR = {
  environmentId: A75_ENV_ID,
  name: "A75 Test Host",
  version: "0.1.0",
  protocolVersion: 1,
  listenAddr: "127.0.0.1:7379",
  requiresPairing: true,
  providers: [
    {
      instanceId: "pi",
      driver: "pi",
      displayName: "Pi",
      enabled: true,
      status: { type: "ready" },
      capabilities: {
        sessions: {
          supportsModelSwitchInSession: true,
          supportsRuntimeModeSwitchInSession: true,
          canResumeAfterRestart: true,
        },
        turns: {
          supportsInterrupt: true,
          supportsActiveSteering: true,
          supportsQueuedMessages: true,
          emitsTurnStarted: true,
          emitsTurnCompleted: true,
        },
        streaming: {
          streamsAssistantText: true,
          streamsReasoning: true,
          streamsToolOutput: true,
        },
        tools: {
          emitsToolStarted: true,
          emitsToolCompleted: true,
          supportsMcpTools: true,
        },
        approvals: {
          supportsCommandApproval: true,
          supportsFileChangeApproval: true,
          supportsStructuredQuestions: true,
        },
        runtimePolicyEnforcement: "native",
      },
      models: [{ id: "default", label: "Pi default", isDefault: true, options: [] }],
    },
  ],
};

function makeNetwork() {
  return {
    "POST http://127.0.0.1:7379/api/pairing/exchange": () => ({
      status: 200,
      body: {
        sessionId: "sess-a75",
        accessToken: "tok-a75",
        maxRuntimeMode: "approval-required",
        expiresAt: "2027-01-01T00:00:00Z",
        scopes: ["orchestration:read", "orchestration:operate"],
        environment: ENVIRONMENT_DESCRIPTOR,
      },
    }),
    "GET http://127.0.0.1:7379/api/environment": () => ({
      status: 200,
      body: ENVIRONMENT_DESCRIPTOR,
    }),
    "GET http://127.0.0.1:7379/api/projects": () => ({ status: 200, body: [] }),
    "GET http://127.0.0.1:7379/api/threads": () => ({ status: 200, body: [] }),
    "GET http://127.0.0.1:7379/api/providers": () => ({ status: 200, body: [] }),
    "GET http://127.0.0.1:7379/api/peer-links": () => ({ status: 200, body: [] }),
    "GET http://127.0.0.1:7379/api/vcs/status": () => ({
      status: 200,
      body: { isRepo: false, branch: null, dirty: false, ahead: 0, behind: 0, files: [] },
    }),
    "POST http://127.0.0.1:7379/api/rpc/dispatch": () => ({
      status: 200,
      body: { ok: true, seq: 1 },
    }),
  };
}

export function RightPanelTabsFixture() {
  const registry = new ClientRegistry();
  const storage = createInMemoryStorage();
  const ready = signal(false);
  const mounted = signal(true);
  const panelWidth = signal(800);
  const closedCount = signal(0);
  const storageSnapshot = signal("");

  const refreshStorage = () => {
    storageSnapshot.set(
      JSON.stringify({
        closedCount: closedCount(),
        rightPanelSurfaces: storage.getItem(RIGHT_PANEL_SURFACES_STORAGE_KEY),
      }),
    );
  };

  const seed = async () => {
    const saved = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7379,
      useTls: false,
      code: "invite-a75",
      deviceLabel: "A75 Fixture",
    });
    const store = registry.getStore(saved.environmentId);
    if (store === null || store === undefined) return;
    const shellA = makeThreadShell(A75_THREAD_A, "Tabs Thread A");
    const shellB = makeThreadShell(A75_THREAD_B, "Tabs Thread B");
    const subA = makeThreadShell(A75_SUB_A, "Subagent Alpha", {
      parentThreadId: A75_THREAD_A,
      relationshipToParent: "subagent",
    });
    store.applyShellMessage({
      type: "snapshot",
      seq: 2,
      projects: [
        {
          id: A75_PROJ_ID,
          title: "Tabs Lab",
          workspaceRoot: "/tmp/a75-lab",
          defaultModelSelection: null,
          createdAt: "2026-12-24T12:00:00Z",
          updatedAt: "2026-12-24T12:00:00Z",
          archivedAt: null,
        },
      ],
      threads: [shellA, shellB, subA],
    });
    store.applyThreadMessage(A75_THREAD_A, {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(shellA),
    });
    store.applyThreadMessage(A75_THREAD_B, {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(shellB),
    });
    store.applyThreadMessage(A75_SUB_A, {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(subA),
    });
    registry.fetchVcsStatus = async () => ({
      rootPath: "/tmp/a75-lab",
      branch: undefined,
      hasPrimaryRemote: true, isDefaultRef: false, hasUpstream: false, aheadOfDefaultCount: 0,
      ahead: 0,
      behind: 0,
      entries: [],
    });
    registry.listFiles = async () => [];
    registry.listTerminals = async () => [];
    registry.refreshPeerLinks = async () => [];
    registry.selectEnvironmentProjectThread(saved.environmentId, A75_PROJ_ID, A75_THREAD_A);
    ready.set(true);
    refreshStorage();
  };

  return (
    <View class="flex-1 flex-col bg-background text-foreground" style={{ height: 560 }}>
      <View class="shrink-0 flex-row flex-wrap items-center gap-1 border-b border-border px-2 py-1">
        <Button testID="a75-init" onPress={() => void seed()}>
          <Text class="text-xs">Init</Text>
        </Button>
        <Button testID="a75-thread-a" onPress={() => registry.activeThreadId.set(A75_THREAD_A)}>
          <Text class="text-xs">Thread A</Text>
        </Button>
        <Button testID="a75-thread-b" onPress={() => registry.activeThreadId.set(A75_THREAD_B)}>
          <Text class="text-xs">Thread B</Text>
        </Button>
        <Button testID="a75-panel-320" onPress={() => panelWidth.set(320)}>
          <Text class="text-xs">Width 320</Text>
        </Button>
        <Button testID="a75-panel-390" onPress={() => panelWidth.set(390)}>
          <Text class="text-xs">Width 390</Text>
        </Button>
        <Button testID="a75-panel-fit" onPress={() => panelWidth.set(360)}>
          <Text class="text-xs">Fit</Text>
        </Button>
        <Button testID="a75-panel-800" onPress={() => panelWidth.set(800)}>
          <Text class="text-xs">Width 800</Text>
        </Button>
        <Button
          testID="a75-remount"
          onPress={() => {
            mounted.set(false);
            queueMicrotask(() => {
              mounted.set(true);
              refreshStorage();
            });
          }}
        >
          <Text class="text-xs">Remount</Text>
        </Button>
        <Button testID="a75-read-storage" onPress={refreshStorage}>
          <Text class="text-xs">Read storage</Text>
        </Button>
        <Text testID="a75-closed-count" class="text-[10px]">
          {`closed:${closedCount()}`}
        </Text>
        <Text testID="a75-storage" class="text-[10px]">
          {storageSnapshot()}
        </Text>
      </View>
      <If when={ready() && mounted()}>
        <View
          testID="a75-panel-frame"
          class="min-h-0 border border-border"
          style={{ width: panelWidth(), height: 300 }}
        >
          <RightPanel
            registry={registry}
            storage={storage}
            onClose={() => {
              closedCount.update((count) => count + 1);
              refreshStorage();
            }}
          />
        </View>
      </If>
    </View>
  );
}

mount(RightPanelTabsFixture);
