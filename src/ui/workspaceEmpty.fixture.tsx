import { mount, signal, Text, View } from "nsh";
import { Toaster } from "nsh-shadcn";

import type { EnvironmentId, ProjectId, ProjectShell } from "../contracts";
import { EnvironmentStore } from "../runtime/environmentStore";
import { ClientRegistry } from "../runtime/registry";
import { NewTopicDialog } from "./NewTopicDialog";
import {
  resolveActiveEnvironmentProjectTarget,
  resolveActiveExplicitProjectOrStandaloneTarget,
  WorkspaceEmpty,
} from "./Workspace";

const ENV_ID = "env-empty-test" as EnvironmentId;
const PROJ_ALPHA_ID = "proj-alpha" as ProjectId;
const PROJ_BETA_ID = "proj-beta" as ProjectId;

const store = new EnvironmentStore(ENV_ID);
store.connectionState.set("connected");
store.shellHydrated.set(true);
store.sessionScopes.set(["orchestration:read", "orchestration:operate"]);

const projectAlpha: ProjectShell = {
  id: PROJ_ALPHA_ID,
  title: "Alpha Core",
  workspaceRoot: "/tmp/alpha-core",
  defaultModelSelection: null,
  archivedAt: null,
  createdAt: "2026-12-30T00:00:00Z",
  updatedAt: "2026-12-30T00:00:00Z",
};

const projectBeta: ProjectShell = {
  id: PROJ_BETA_ID,
  title: "Beta App",
  workspaceRoot: "/tmp/beta-app",
  defaultModelSelection: null,
  archivedAt: null,
  createdAt: "2026-12-31T00:00:00Z",
  updatedAt: "2026-12-31T00:00:00Z",
};

store.projects.set([projectAlpha, projectBeta]);

const registry = new ClientRegistry();
const saved = {
  environmentId: ENV_ID,
  displayName: "Local Dev",
  host: "127.0.0.1",
  port: 7319,
  tls: false,
  sessionId: "sess-empty-1",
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
    return Promise.resolve({ status: "accepted", commandId: "cmd-1", seq: 1 });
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
registry.activeProjectId.set(PROJ_BETA_ID);

const newTopicOpen = signal(false);
const lastThreadTarget = signal("none");

function Fixture() {
  return (
    <View class="h-screen w-screen flex-col bg-background">
      <View class="flex-row items-center gap-2 border-b border-border px-2 py-1">
        <View
          role="button"
          focusable
          testID="fixture-select-none"
          onPress={() => registry.activeProjectId.set(null)}
        >
          <Text>clear-project</Text>
        </View>
        <View
          role="button"
          focusable
          testID="fixture-disconnect"
          onPress={() => store.connectionState.set("disconnected")}
        >
          <Text>disconnect</Text>
        </View>
        <View
          role="button"
          focusable
          testID="fixture-clear-projects"
          onPress={() => {
            store.connectionState.set("connected");
            store.sessionScopes.set(["orchestration:read", "orchestration:operate"]);
            store.projects.set([]);
            registry.activeProjectId.set(null);
          }}
        >
          <Text>clear-projects</Text>
        </View>
        <View
          role="button"
          focusable
          testID="fixture-readonly"
          onPress={() => {
            store.connectionState.set("connected");
            store.sessionScopes.set(["orchestration:read"]);
          }}
        >
          <Text>readonly</Text>
        </View>
        <Text testID="fixture-thread-target">{lastThreadTarget()}</Text>
      </View>

      <WorkspaceEmpty
        registry={registry}
        onOpenNeedsYou={() => {}}
        onOpenRunning={() => {}}
        onOpenPairing={() => {}}
        onNewThread={() => {
          const target = resolveActiveExplicitProjectOrStandaloneTarget(registry);
          lastThreadTarget.set(
            target ? `${target.environmentId}:${target.projectId ?? "standalone"}` : "none",
          );
        }}
        onNewTopic={() => newTopicOpen.set(true)}
      />

      <NewTopicDialog
        registry={registry}
        open={newTopicOpen()}
        environmentId={registry.activeEnvironmentId()}
        initialProject={resolveActiveEnvironmentProjectTarget(registry)}
        onClose={() => newTopicOpen.set(false)}
      />
      <Toaster />
    </View>
  );
}

mount(Fixture);
