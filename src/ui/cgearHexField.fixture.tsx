import { mount, signal, Text, View } from "nsh";

import type { EnvironmentId } from "../contracts";
import { EnvironmentStore } from "../runtime/environmentStore";
import { ClientRegistry } from "../runtime/registry";
import { CGearHexField } from "./CGearHexField";

const ENV_ID = "env-hex-test" as EnvironmentId;
const store = new EnvironmentStore(ENV_ID);
store.connectionState.set("connected");

const saved = {
  environmentId: ENV_ID,
  displayName: "Radar Host",
  host: "127.0.0.1",
  port: 7319,
  tls: false,
  sessionId: "sess-hex",
  maxRuntimeMode: "full-access" as const,
  scopes: ["orchestration:read", "orchestration:operate"] as const,
};

const registry = new ClientRegistry();
(registry as unknown as { connections: Map<string, unknown> }).connections.set(ENV_ID, {
  environmentId: ENV_ID,
  saved,
  store,
  supervisor: {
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
  },
});
(registry as unknown as { refreshConnectionSignals: () => void }).refreshConnectionSignals();
registry.environments.set([saved as unknown as ReturnType<ClientRegistry["environments"]>[number]]);
registry.activeEnvironmentId.set(ENV_ID);

const events = signal<string[]>([]);
const quiet = signal(false);

const record = (name: string) => () => {
  events.update((prev) => [...prev, name]);
};

mount(() => (
  <View class="h-full w-full flex-col items-center justify-center gap-4 bg-background">
    <CGearHexField
      registry={registry}
      quiet={quiet()}
      onOpenNeedsYou={record("needs")}
      onOpenRunning={record("running")}
      onOpenServers={record("servers")}
    />
    <Text testID="hex-events">{() => JSON.stringify(events())}</Text>
    <View
      role="button"
      focusable
      testID="hex-toggle-quiet"
      onPress={() => quiet.update((v) => !v)}
    >
      <Text>Toggle quiet</Text>
    </View>
  </View>
));
