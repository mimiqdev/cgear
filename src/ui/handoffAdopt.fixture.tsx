import { computed, mount, signal, Storage, Text, View } from "nsh";
import { Button } from "nsh/base";

import type {
  EnvironmentDescriptor,
  PeerLinkRecord,
  ProjectShell,
  RuntimeMode,
  ThreadDetail,
  ThreadShell,
} from "../contracts";
import { ClientRegistry } from "../runtime";
import { ChatHeader } from "./ChatHeader";
import { HandoffDialog } from "./HandoffDialog";

const envDescriptor: EnvironmentDescriptor = {
  environmentId: "env-local",
  name: "Local Host",
  version: "0.1.0",
  protocolVersion: 1,
  listenAddr: "127.0.0.1:7320",
  requiresPairing: true,
  providers: [],
};

const project: ProjectShell = {
  id: "proj-1",
  title: "Demo Project",
  workspaceRoot: "/tmp/demo",
  defaultModelSelection: null,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  archivedAt: null,
};

const peerLink: PeerLinkRecord = {
  id: "link-limited",
  peerEnvironmentId: "env-remote",
  peerName: "Remote Box",
  peerBaseUrl: "http://127.0.0.1:9000",
  maxRuntimeMode: "approval-required",
  accessTokenHint: "tok…",
  createdAt: "2026-01-01T00:00:00Z",
};

function makeThread(mode: "adopted" | "no-handoff"): ThreadShell {
  return {
    id: mode === "adopted" ? "t-fenced" : "t-fenced-no-handoff",
    projectId: "proj-1",
    title: mode === "adopted" ? "Adopted Fenced" : "Bare Fenced",
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: mode === "adopted" ? "t-fenced" : "t-fenced-no-handoff",
    },
    workspace: { mode: "worktree", backend: "git-worktree", branch: "review/31", rootPath: "/tmp/review" },
    status: "idle",
    activeRunId: null,
    latestRunId: null,
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount: 1,
    lastError: null,
    latestMessagePreview: "hello",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:01:00Z",
    archivedAt: null,
    linkOrigin: {
      sourceEnvironmentId: "env-remote",
      linkId: "link-limited",
      fenced: true,
    },
    ...(mode === "adopted"
      ? {
          handoff: {
            id: "handoff-1",
            threadId: "t-fenced",
            mode: "conversation-only" as const,
            status: "adopted" as const,
            sourceEnvironmentId: "env-remote",
            targetEnvironmentId: "env-local",
            targetProjectId: "proj-1",
            createdAt: "2026-01-01T00:00:30Z",
            updatedAt: "2026-01-01T00:01:00Z",
          },
        }
      : {}),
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

function HandoffAdoptFixture() {
  const registry = new ClientRegistry();
  const handoffOpen = signal(false);
  const ready = signal(false);
  const activeFenced = computed(() => {
    const store = registry.activeStore();
    const id = registry.activeThreadId();
    if (store === null || id === null) return "none";
    const thread =
      store.activeThreadDetail()?.thread ??
      store.threads().find((entry) => entry.id === id) ??
      null;
    if (thread === null) return "none";
    return thread.linkOrigin?.fenced === true ? "fenced" : "normal";
  });

  const setup = async (maxRuntimeMode: RuntimeMode, mode: "adopted" | "no-handoff") => {
    await Storage.clear();
    const saved = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7320,
      useTls: false,
      code: maxRuntimeMode === "full-access" ? "full" : "limited",
      deviceLabel: "Fixture",
    });
    const store = registry.getStore(saved.environmentId)!;
    const thread = makeThread(mode);
    store.setPeerLinks([peerLink]);
    store.applyShellMessage({
      type: "snapshot",
      seq: 5,
      projects: [project],
      threads: [thread],
    });
    store.applyThreadMessage(thread.id, {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(thread),
    });
    registry.selectEnvironmentProjectThread(saved.environmentId, project.id, thread.id);
    handoffOpen.set(false);
    ready.set(true);
  };

  return (
    <View class="flex-1 bg-background p-4 gap-3">
      <View class="flex-row gap-2">
        <Button
          testID="fixture-load-full"
          onPress={() => void setup("full-access", "adopted")}
        >
          <Text>Load full</Text>
        </Button>
        <Button
          testID="fixture-load-limited"
          onPress={() => void setup("approval-required", "adopted")}
        >
          <Text>Load limited</Text>
        </Button>
        <Button
          testID="fixture-load-bare"
          onPress={() => void setup("full-access", "no-handoff")}
        >
          <Text>Load bare</Text>
        </Button>
        <Button
          testID="fixture-open-handoff"
          onPress={() => handoffOpen.set(true)}
        >
          <Text>Open handoff</Text>
        </Button>
        <Text testID="fixture-state">{`${ready() ? "ready" : "idle"}:${activeFenced()}`}</Text>
      </View>

      <ChatHeader
        registry={registry}
        onOpenHandoff={() => handoffOpen.set(true)}
      />

      <HandoffDialog
        registry={registry}
        open={handoffOpen()}
        onOpenChange={(open) => handoffOpen.set(open)}
      />
    </View>
  );
}

mount(HandoffAdoptFixture);
