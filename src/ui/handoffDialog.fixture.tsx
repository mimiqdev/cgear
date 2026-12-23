import {
  cleanup,
  computed,
  keymap,
  mount,
  signal,
  Storage,
  Text,
  View,
  type Signal,
} from "nsh";
import { Button } from "nsh/base";

import type {
  EnvironmentDescriptor,
  PeerLinkRecord,
  ProjectShell,
  RuntimeMode,
  ThreadDetail,
  ThreadHandoffRecord,
  ThreadHandoffStatus,
  ThreadShell,
} from "../contracts";
import { ClientRegistry } from "../runtime";
import { HandoffDialog } from "./HandoffDialog";

const envADescriptor: EnvironmentDescriptor = {
  environmentId: "env-a",
  name: "Host A",
  version: "0.1.0",
  protocolVersion: 1,
  listenAddr: "127.0.0.1:7331",
  requiresPairing: true,
  providers: [],
};

const envBDescriptor: EnvironmentDescriptor = {
  environmentId: "env-b",
  name: "Host B",
  version: "0.1.0",
  protocolVersion: 1,
  listenAddr: "127.0.0.1:7332",
  requiresPairing: true,
  providers: [],
};

const projectA: ProjectShell = {
  id: "proj-a",
  title: "Project A",
  workspaceRoot: "/tmp/proj-a",
  defaultModelSelection: null,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  archivedAt: null,
};

const projectB: ProjectShell = {
  id: "proj-b",
  title: "Project B",
  workspaceRoot: "/tmp/proj-b",
  defaultModelSelection: null,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  archivedAt: null,
};

const peerLinkA: PeerLinkRecord = {
  id: "link-a",
  peerEnvironmentId: "env-peer-a",
  peerName: "Peer Alpha",
  peerBaseUrl: "http://127.0.0.1:7401",
  maxRuntimeMode: "full-access",
  accessTokenHint: "tok-a…",
  createdAt: "2026-01-01T00:00:00Z",
};

const peerLinkB: PeerLinkRecord = {
  id: "link-b",
  peerEnvironmentId: "env-peer-b",
  peerName: "Peer Beta",
  peerBaseUrl: "http://127.0.0.1:7402",
  maxRuntimeMode: "full-access",
  accessTokenHint: "tok-b…",
  createdAt: "2026-01-01T00:00:00Z",
};

function makeHandoff(
  id: string,
  threadId: string,
  status: ThreadHandoffStatus,
  sourceEnvironmentId: string,
  targetEnvironmentId: string,
  targetProjectId: string,
  updatedAt = "2026-01-01T00:01:00Z",
  overrides: Partial<ThreadHandoffRecord> = {},
): ThreadHandoffRecord {
  return {
    id,
    threadId,
    mode: "conversation-only",
    status,
    sourceEnvironmentId,
    targetEnvironmentId,
    targetProjectId,
    createdAt: "2026-01-01T00:00:30Z",
    updatedAt,
    ...overrides,
  };
}

function makeThread(
  id: string,
  projectId: string,
  title: string,
  overrides: Partial<ThreadShell> = {},
): ThreadShell {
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
    itemCount: 1,
    lastError: null,
    latestMessagePreview: "fixture",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:01:00Z",
    archivedAt: null,
    ...overrides,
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

function holdGate(
  hold: boolean,
  queue: Array<() => void>,
  pending: Signal<number>,
): Promise<void> | null {
  if (!hold) return null;
  pending.update((n) => n + 1);
  return new Promise<void>((resolve) => {
    queue.push(() => {
      pending.update((n) => n - 1);
      resolve();
    });
  });
}

function HandoffDialogFixture() {
  const registry = new ClientRegistry();
  const ready = signal(false);
  const envAId = signal<string | null>(null);
  const envBId = signal<string | null>(null);
  const handoffOpen = signal(false);

  const holdPreview = signal(false);
  const holdStart = signal(false);
  const holdCancel = signal(false);
  const holdAdopt = signal(false);
  const holdLinks = signal(false);

  const previewCalls = signal(0);
  const startCalls = signal(0);
  const cancelCalls = signal(0);
  const adoptCalls = signal(0);
  const linksCalls = signal(0);

  const previewPending = signal(0);
  const startPending = signal(0);
  const cancelPending = signal(0);
  const adoptPending = signal(0);
  const linksPending = signal(0);

  const previewSettled = signal(0);
  const startSettled = signal(0);
  const cancelSettled = signal(0);
  const adoptSettled = signal(0);
  const linksSettled = signal(0);

  const previewQueue: Array<() => void> = [];
  const startQueue: Array<() => void> = [];
  const cancelQueue: Array<() => void> = [];
  const adoptQueue: Array<() => void> = [];
  const linksQueue: Array<() => void> = [];

  const releaseNext = (queue: Array<() => void>) => {
    const next = queue.shift();
    if (next !== undefined) next();
  };

  const origPreview = registry.previewHandoff.bind(registry);
  registry.previewHandoff = async (envId, tid, request, abortSignal) => {
    previewCalls.update((n) => n + 1);
    const gate = holdGate(holdPreview(), previewQueue, previewPending);
    if (gate !== null) await gate;
    try {
      if (abortSignal === undefined) return await origPreview(envId, tid, request);
      return await origPreview(envId, tid, request, abortSignal);
    } finally {
      previewSettled.update((n) => n + 1);
    }
  };

  const origStart = registry.startHandoff.bind(registry);
  registry.startHandoff = async (envId, tid, request) => {
    startCalls.update((n) => n + 1);
    const gate = holdGate(holdStart(), startQueue, startPending);
    if (gate !== null) await gate;
    try {
      return await origStart(envId, tid, request);
    } finally {
      startSettled.update((n) => n + 1);
    }
  };

  const origCancel = registry.cancelHandoff.bind(registry);
  registry.cancelHandoff = async (envId, tid, handoffId) => {
    cancelCalls.update((n) => n + 1);
    const gate = holdGate(holdCancel(), cancelQueue, cancelPending);
    if (gate !== null) await gate;
    try {
      return await origCancel(envId, tid, handoffId);
    } finally {
      cancelSettled.update((n) => n + 1);
    }
  };

  const origAdopt = registry.adoptHandoff.bind(registry);
  registry.adoptHandoff = async (envId, tid, linkId) => {
    adoptCalls.update((n) => n + 1);
    const gate = holdGate(holdAdopt(), adoptQueue, adoptPending);
    if (gate !== null) await gate;
    try {
      return await origAdopt(envId, tid, linkId);
    } finally {
      adoptSettled.update((n) => n + 1);
    }
  };

  const origRefreshLinks = registry.refreshPeerLinks.bind(registry);
  registry.refreshPeerLinks = async (envId, abortSignal) => {
    linksCalls.update((n) => n + 1);
    const gate = holdGate(holdLinks(), linksQueue, linksPending);
    if (gate !== null) await gate;
    try {
      if (abortSignal === undefined) return await origRefreshLinks(envId);
      return await origRefreshLinks(envId, abortSignal);
    } finally {
      linksSettled.update((n) => n + 1);
    }
  };

  const activeInfo = computed(() => {
    const env = registry.activeEnvironmentId() ?? "none";
    const tid = registry.activeThreadId() ?? "none";
    const store = registry.activeStore();
    const thread = store?.threads().find((entry) => entry.id === tid) ?? null;
    const fenced = thread?.linkOrigin?.fenced === true ? "fenced" : "normal";
    const handoff = thread?.handoff?.id ?? "none";
    return `${env}:${tid}:${fenced}:${handoff}`;
  });

  const statusText = computed(() => {
    const hold = `p${holdPreview() ? 1 : 0},s${holdStart() ? 1 : 0},c${
      holdCancel() ? 1 : 0
    },a${holdAdopt() ? 1 : 0},l${holdLinks() ? 1 : 0}`;
    const calls = `p${previewCalls()},s${startCalls()},c${cancelCalls()},a${adoptCalls()},l${linksCalls()}`;
    const pending = `p${previewPending()},s${startPending()},c${cancelPending()},a${adoptPending()},l${linksPending()}`;
    const settled = `p${previewSettled()},s${startSettled()},c${cancelSettled()},a${adoptSettled()},l${linksSettled()}`;
    return `ready=${ready() ? 1 : 0};active=${activeInfo()};hold=${hold};calls=${calls};pending=${pending};settled=${settled}`;
  });

  const selectThread = (env: string | null, tid: string) => {
    if (env === null) return;
    const store = registry.getStore(env);
    if (store === null) return;
    const thread = store.threads().find((entry) => entry.id === tid);
    if (thread === undefined) return;
    registry.selectEnvironmentProjectThread(env, thread.projectId, tid);
  };

  const setActiveEnvMode = (mode: RuntimeMode) => {
    const active = registry.activeEnvironmentId();
    if (active === null) return;
    registry.environments.update((environments) =>
      environments.map((env) =>
        env.environmentId === active ? { ...env, maxRuntimeMode: mode } : env,
      ),
    );
  };

  const setup = async () => {
    await Storage.clear();
    const savedA = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7331,
      useTls: false,
      code: "full-a",
      deviceLabel: "Fixture A",
    });
    const savedB = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7332,
      useTls: false,
      code: "full-b",
      deviceLabel: "Fixture B",
    });
    envAId.set(savedA.environmentId);
    envBId.set(savedB.environmentId);

    const storeA = registry.getStore(savedA.environmentId);
    const storeB = registry.getStore(savedB.environmentId);
    if (storeA === null || storeB === null) return;

    const threadsA: ThreadShell[] = [
      makeThread("t-shared", projectA.id, "Shared Title"),
      makeThread("t-second", projectA.id, "Shared Title"),
      makeThread("t-offered", projectA.id, "Offered Thread", {
        handoff: makeHandoff(
          "ho-offered-a",
          "t-offered",
          "offered",
          "env-a",
          "env-peer-a",
          "proj-one",
        ),
      }),
      makeThread("t-fenced", projectA.id, "Fenced Thread", {
        linkOrigin: {
          sourceEnvironmentId: "env-peer-a",
          linkId: "link-a",
          fenced: true,
        },
        handoff: makeHandoff(
          "ho-fenced-a",
          "t-fenced",
          "adopted",
          "env-peer-a",
          "env-a",
          projectA.id,
        ),
      }),
      makeThread("t-released", projectA.id, "Released Thread", {
        handoff: makeHandoff(
          "ho-released-a",
          "t-released",
          "released",
          "env-a",
          "env-peer-a",
          "proj-one",
          "2026-01-01T00:05:00Z",
          { mode: "with-workspace", error: "peer connection lost after release" },
        ),
      }),
      makeThread("t-released-clean", projectA.id, "Released Clean", {
        handoff: makeHandoff(
          "ho-released-clean",
          "t-released-clean",
          "released",
          "env-a",
          "env-peer-a",
          "proj-one",
          "2026-01-01T00:06:00Z",
        ),
      }),
    ];
    const threadsB: ThreadShell[] = [
      makeThread("t-shared", projectB.id, "Shared Title"),
      makeThread("t-offered", projectB.id, "Offered Thread", {
        handoff: makeHandoff(
          "ho-offered-b",
          "t-offered",
          "offered",
          "env-b",
          "env-peer-b",
          "proj-two",
        ),
      }),
      makeThread("t-fenced", projectB.id, "Fenced Thread", {
        linkOrigin: {
          sourceEnvironmentId: "env-peer-b",
          linkId: "link-b",
          fenced: true,
        },
        handoff: makeHandoff(
          "ho-fenced-b",
          "t-fenced",
          "adopted",
          "env-peer-b",
          "env-b",
          projectB.id,
        ),
      }),
      makeThread("t-released", projectB.id, "Released Thread", {
        handoff: makeHandoff(
          "ho-released-b",
          "t-released",
          "released",
          "env-b",
          "env-peer-b",
          "proj-two",
          "2026-01-01T00:07:00Z",
          { mode: "with-workspace", error: "env-b source connection reset" },
        ),
      }),
    ];

    storeA.setPeerLinks([peerLinkA]);
    storeB.setPeerLinks([peerLinkB]);
    storeA.applyShellMessage({
      type: "snapshot",
      seq: 10,
      projects: [projectA],
      threads: threadsA,
    });
    storeB.applyShellMessage({
      type: "snapshot",
      seq: 10,
      projects: [projectB],
      threads: threadsB,
    });
    for (const thread of threadsA) {
      storeA.applyThreadMessage(thread.id, {
        type: "snapshot",
        seq: 2,
        detail: makeDetail(thread),
      });
    }
    for (const thread of threadsB) {
      storeB.applyThreadMessage(thread.id, {
        type: "snapshot",
        seq: 2,
        detail: makeDetail(thread),
      });
    }

    registry.selectEnvironmentProjectThread(savedA.environmentId, projectA.id, "t-shared");
    handoffOpen.set(false);
    ready.set(true);
  };

  const selectAShared = () => selectThread(envAId(), "t-shared");
  const selectASecond = () => selectThread(envAId(), "t-second");
  const selectAOffered = () => selectThread(envAId(), "t-offered");
  const selectAFenced = () => selectThread(envAId(), "t-fenced");
  const selectAReleased = () => selectThread(envAId(), "t-released");
  const selectAReleasedClean = () => selectThread(envAId(), "t-released-clean");
  const selectBShared = () => selectThread(envBId(), "t-shared");
  const selectBOffered = () => selectThread(envBId(), "t-offered");
  const selectBFenced = () => selectThread(envBId(), "t-fenced");
  const selectBReleased = () => selectThread(envBId(), "t-released");

  const bind = (keys: string, action: () => void) => {
    cleanup(keymap.bind(keys, action, { when: "always", repeat: false }));
  };
  bind("mod+alt+1", selectAShared);
  bind("mod+alt+2", selectASecond);
  bind("mod+alt+3", selectAOffered);
  bind("mod+alt+4", selectAFenced);
  bind("mod+alt+5", selectBShared);
  bind("mod+alt+6", selectBOffered);
  bind("mod+alt+7", selectBFenced);
  bind("mod+alt+r", selectAReleased);
  bind("mod+alt+t", selectAReleasedClean);
  bind("mod+alt+g", selectBReleased);
  bind("mod+alt+p", () => holdPreview.update((value) => !value));
  bind("mod+alt+s", () => holdStart.update((value) => !value));
  bind("mod+alt+x", () => holdCancel.update((value) => !value));
  bind("mod+alt+a", () => holdAdopt.update((value) => !value));
  bind("mod+alt+k", () => holdLinks.update((value) => !value));
  bind("mod+alt+8", () => releaseNext(previewQueue));
  bind("mod+alt+9", () => releaseNext(startQueue));
  bind("mod+alt+0", () => releaseNext(cancelQueue));
  bind("mod+alt+c", () => releaseNext(adoptQueue));
  bind("mod+alt+l", () => releaseNext(linksQueue));
  bind("mod+alt+m", () => setActiveEnvMode("approval-required"));
  bind("mod+alt+f", () => setActiveEnvMode("full-access"));

  return (
    <View class="flex-1 bg-background p-2 gap-2" style={{ height: 780 }}>
      <View class="flex-row flex-wrap items-center gap-1">
        <Button testID="fixture-setup" onPress={() => void setup()}>
          <Text class="text-xs">Setup</Text>
        </Button>
        <Button testID="fixture-select-a-shared" onPress={selectAShared}>
          <Text class="text-xs">A shared</Text>
        </Button>
        <Button testID="fixture-select-a-second" onPress={selectASecond}>
          <Text class="text-xs">A second</Text>
        </Button>
        <Button testID="fixture-select-a-offered" onPress={selectAOffered}>
          <Text class="text-xs">A offered</Text>
        </Button>
        <Button testID="fixture-select-a-fenced" onPress={selectAFenced}>
          <Text class="text-xs">A fenced</Text>
        </Button>
        <Button testID="fixture-select-a-released" onPress={selectAReleased}>
          <Text class="text-xs">A released</Text>
        </Button>
        <Button testID="fixture-select-a-released-clean" onPress={selectAReleasedClean}>
          <Text class="text-xs">A released clean</Text>
        </Button>
        <Button testID="fixture-select-b-shared" onPress={selectBShared}>
          <Text class="text-xs">B shared</Text>
        </Button>
        <Button testID="fixture-select-b-offered" onPress={selectBOffered}>
          <Text class="text-xs">B offered</Text>
        </Button>
        <Button testID="fixture-select-b-fenced" onPress={selectBFenced}>
          <Text class="text-xs">B fenced</Text>
        </Button>
        <Button testID="fixture-select-b-released" onPress={selectBReleased}>
          <Text class="text-xs">B released</Text>
        </Button>
        <Button testID="fixture-open-handoff" onPress={() => handoffOpen.set(true)}>
          <Text class="text-xs">Open handoff</Text>
        </Button>
      </View>
      <View class="flex-row flex-wrap items-center gap-1">
        <Button testID="fixture-hold-preview" onPress={() => holdPreview.update((value) => !value)}>
          <Text class="text-xs">Hold preview</Text>
        </Button>
        <Button testID="fixture-hold-start" onPress={() => holdStart.update((value) => !value)}>
          <Text class="text-xs">Hold start</Text>
        </Button>
        <Button testID="fixture-hold-cancel" onPress={() => holdCancel.update((value) => !value)}>
          <Text class="text-xs">Hold cancel</Text>
        </Button>
        <Button testID="fixture-hold-adopt" onPress={() => holdAdopt.update((value) => !value)}>
          <Text class="text-xs">Hold adopt</Text>
        </Button>
        <Button testID="fixture-hold-links" onPress={() => holdLinks.update((value) => !value)}>
          <Text class="text-xs">Hold links</Text>
        </Button>
      </View>
      <View class="flex-row flex-wrap items-center gap-1">
        <Button testID="fixture-release-preview" onPress={() => releaseNext(previewQueue)}>
          <Text class="text-xs">Release preview</Text>
        </Button>
        <Button testID="fixture-release-start" onPress={() => releaseNext(startQueue)}>
          <Text class="text-xs">Release start</Text>
        </Button>
        <Button testID="fixture-release-cancel" onPress={() => releaseNext(cancelQueue)}>
          <Text class="text-xs">Release cancel</Text>
        </Button>
        <Button testID="fixture-release-adopt" onPress={() => releaseNext(adoptQueue)}>
          <Text class="text-xs">Release adopt</Text>
        </Button>
        <Button testID="fixture-release-links" onPress={() => releaseNext(linksQueue)}>
          <Text class="text-xs">Release links</Text>
        </Button>
        <Button testID="fixture-limit-active" onPress={() => setActiveEnvMode("approval-required")}>
          <Text class="text-xs">Limit active</Text>
        </Button>
        <Button testID="fixture-full-active" onPress={() => setActiveEnvMode("full-access")}>
          <Text class="text-xs">Full active</Text>
        </Button>
      </View>
      <Text testID="fixture-state" class="text-xs font-mono text-muted-foreground">
        {statusText()}
      </Text>

      <HandoffDialog
        registry={registry}
        open={handoffOpen()}
        onOpenChange={(open) => handoffOpen.set(open)}
      />
    </View>
  );
}

mount(HandoffDialogFixture);
