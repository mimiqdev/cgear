import { mount, signal, Text, View } from "nsh";
import { Toaster } from "nsh-shadcn";
import { UiButton } from "./primitives";

import type {
  EnvironmentId,
  ProjectId,
  ProjectShell,
  ThreadId,
  ThreadShell,
} from "../contracts";
import { EnvironmentStore } from "../runtime/environmentStore";
import { ClientRegistry } from "../runtime/registry";
import { CommandPalette } from "./CommandPalette";

const ENV_ID = "env-palette-test" as EnvironmentId;
const PROJ_ID = "proj-cgear" as ProjectId;

const store = new EnvironmentStore(ENV_ID);
store.connectionState.set("connected");

const registry = new ClientRegistry();
const saved = {
  environmentId: ENV_ID,
  displayName: "Studio Host",
  host: "127.0.0.1",
  port: 7319,
  tls: false,
  sessionId: "sess-1",
  maxRuntimeMode: "full-access" as const,
  scopes: ["orchestration:read", "orchestration:operate"] as const,
};
const fakeSupervisor = {
  subscribeThread() {},
  unsubscribeThread() {},
  start() {},
  stop() {
    return Promise.resolve();
  },
  refreshShell() {
    return Promise.resolve();
  },
  dispatchCommand() {
    return Promise.resolve({});
  },
  snapshotSubscriptions() {
    return {};
  },
};

(registry as unknown as { connections: Map<string, unknown> }).connections.set(ENV_ID, {
  environmentId: ENV_ID,
  saved,
  store,
  supervisor: fakeSupervisor,
});
(registry as unknown as { refreshConnectionSignals: () => void }).refreshConnectionSignals();
registry.environments.set([saved as unknown as ReturnType<ClientRegistry["environments"]>[number]]);
registry.activeEnvironmentId.set(ENV_ID);
registry.activeProjectId.set(PROJ_ID);

const project: ProjectShell = {
  id: PROJ_ID,
  title: "C-Gear Studio",
  workspaceRoot: "/workspace/cgear",
  defaultModelSelection: null,
  archivedAt: null,
  createdAt: "2026-12-23T00:00:00Z",
  updatedAt: "2026-12-29T00:00:00Z",
};

const makeThread = (
  id: string,
  title: string,
  overrides: Partial<ThreadShell> = {},
): ThreadShell => ({
  id: id as ThreadId,
  projectId: PROJ_ID,
  title,
  createdBy: "user",
  creationSource: "client",
  providerInstanceId: "codex",
  modelSelection: {
    instanceId: "codex",
    model: "gpt-6.3-astra",
  },
  runtimeMode: "full-access",
  interactionMode: "default",
  lineage: overrides.lineage ?? {
    parentThreadId: null,
    rootThreadId: id as ThreadId,
    relationshipToParent: null,
  },
  status: overrides.status ?? "idle",
  activeRunId: null,
  latestRunId: null,
  activeProviderThreadId: null,
  pendingRequestCount: 0,
  itemCount: 0,
  lastError: null,
  latestMessagePreview: null,
  createdAt: "2026-12-29T00:00:00Z",
  updatedAt: "2026-12-29T00:00:00Z",
  archivedAt: overrides.archivedAt ?? null,
  ...overrides,
});

store.projects.set([project]);
store.threads.set([
  makeThread("t-active-1", "Active Alpha"),
  makeThread("t-active-2", "Active Beta"),
  makeThread("t-sub-running", "Live Worker", {
    status: "running",
    lineage: {
      parentThreadId: "t-active-1" as ThreadId,
      rootThreadId: "t-active-1" as ThreadId,
      relationshipToParent: "subagent",
    },
  }),
  makeThread("t-sub-done", "Settled Subagent Child", {
    status: "idle",
    settledOverride: "settled",
    lineage: {
      parentThreadId: "t-active-1" as ThreadId,
      rootThreadId: "t-active-1" as ThreadId,
      relationshipToParent: "subagent",
    },
  }),
  makeThread("t-settled-top", "Finished Top Thread", {
    settledOverride: "settled",
  }),
  makeThread("t-archived", "Archived History Thread", {
    archivedAt: "2026-12-28T00:00:00Z",
  }),
]);

function FixtureApp() {
  const open = signal(true);
  const selected = signal("none");

  return (
    <View class="flex-1 bg-background p-4">
      <UiButton
        testID="reopen-palette"
        variant="secondary"
        label="Open palette"
        onPress={() => open.set(true)}
      />
      <Text testID="selected-thread">{() => selected()}</Text>
      <Text testID="selected-project">{() => registry.activeProjectId() ?? "none"}</Text>
      <Text testID="palette-open">{() => (open() ? "open" : "closed")}</Text>
      <CommandPalette
        registry={registry}
        open={open()}
        onOpenChange={(next) => {
          open.set(next);
          if (!next) {
            const active = registry.activeThreadId();
            if (active) selected.set(active);
          }
        }}
        onOpenSettings={() => {}}
        onOpenAddProject={() => {}}
      />
      <Toaster />
    </View>
  );
}

mount(FixtureApp);
