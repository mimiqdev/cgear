import { mount, signal, Storage, Text, View } from "nsh";
import { Button } from "nsh/base";

import type {
  EnvironmentDescriptor,
  ProjectShell,
  ThreadDetail,
  ThreadShell,
} from "../contracts";
import { ClientRegistry } from "../runtime";
import { ChatComposer } from "./ChatComposer";
import { ImagePreviewDialog, type ImagePreviewItem } from "./ImagePreviewDialog";

const ONE_PIXEL_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const envDescriptor: EnvironmentDescriptor = {
  environmentId: "env-a31",
  name: "A31 Host",
  version: "0.1.0",
  protocolVersion: 1,
  listenAddr: "127.0.0.1:7341",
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

const project: ProjectShell = {
  id: "proj-a31",
  title: "A31 Demo",
  workspaceRoot: "/tmp/a31-demo",
  defaultModelSelection: null,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  archivedAt: null,
};

function makeThread(id: string, title: string): ThreadShell {
  return {
    id,
    projectId: "proj-a31",
    title,
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default" },
    runtimeMode: "approval-required",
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

function ComposerImagePreviewFixture() {
  const registry = new ClientRegistry();
  const active = signal("none");
  const standaloneOpen = signal(false);
  const standaloneItems = signal<ImagePreviewItem[]>([
    {
      id: "broken",
      src: null,
      name: "missing.png",
      mimeType: "image/png",
      sizeBytes: 120,
    },
    {
      id: "valid",
      src: ONE_PIXEL_PNG,
      name: "ok.png",
      mimeType: "image/png",
      sizeBytes: 68,
    },
  ]);

  const setup = async () => {
    await Storage.clear();
    const saved = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7341,
      useTls: false,
      code: "ok",
      deviceLabel: "Fixture",
    });
    const store = registry.getStore(saved.environmentId)!;
    const t1 = makeThread("t-img-1", "Images One");
    const t2 = makeThread("t-img-2", "Images Two");
    store.applyShellMessage({
      type: "snapshot",
      seq: 2,
      projects: [project],
      threads: [t1, t2],
    });
    store.applyThreadMessage(t1.id, { type: "snapshot", seq: 2, detail: makeDetail(t1) });
    store.applyThreadMessage(t2.id, { type: "snapshot", seq: 2, detail: makeDetail(t2) });
    registry.selectEnvironmentProjectThread(saved.environmentId, project.id, t1.id);
    active.set("t-img-1");
  };

  const switchTo = (threadId: string) => {
    const envId = registry.activeEnvironmentId();
    if (envId === null) return;
    registry.selectEnvironmentProjectThread(envId, project.id, threadId);
    active.set(threadId);
  };

  return (
    <View class="flex-1 bg-background">
      <View class="flex-row flex-wrap gap-1 p-2">
        <Button testID="a31-init" onPress={() => void setup()}>
          <Text>Init</Text>
        </Button>
        <Button testID="a31-go-t1" onPress={() => switchTo("t-img-1")}>
          <Text>Thread 1</Text>
        </Button>
        <Button testID="a31-go-t2" onPress={() => switchTo("t-img-2")}>
          <Text>Thread 2</Text>
        </Button>
        <Button testID="a31-open-standalone" onPress={() => standaloneOpen.set(true)}>
          <Text>Open broken</Text>
        </Button>
        <Text testID="a31-state">{`ctx|${active()}`}</Text>
      </View>

      <View class="flex-1" />

      <ChatComposer registry={registry} />

      <ImagePreviewDialog
        open={standaloneOpen()}
        items={standaloneItems()}
        initialIndex={0}
        onClose={() => standaloneOpen.set(false)}
      />
    </View>
  );
}

mount(ComposerImagePreviewFixture);
