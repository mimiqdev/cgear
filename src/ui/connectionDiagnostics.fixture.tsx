import { mount, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";

import type { EnvironmentId } from "../contracts";
import { ClientRegistry, createMemoryCredentialStore } from "../runtime";
import { ConnectionDiagnostics } from "./ConnectionDiagnostics";

export const ALPHA_TOKEN = "tok-alpha-super-secret-do-not-render";
export const BETA_TOKEN = "tok-beta-super-secret-do-not-render";

export function ConnectionDiagnosticsFixture() {
  const credentialStore = createMemoryCredentialStore();
  const registry = new ClientRegistry({ credentialStore });

  const status = signal("initializing");
  const targetEnvId = signal<EnvironmentId | null>(null);
  const pairingOpenedCount = signal(0);

  const origListSessions = registry.listAuthorizedSessions.bind(registry);
  const slowAlphaSession = signal(false);
  const slowAlphaState = signal("idle");

  registry.listAuthorizedSessions = async (envId: EnvironmentId) => {
    if (envId === "env-alpha" && slowAlphaSession()) {
      slowAlphaState.set("started");
      await new Promise((resolve) => setTimeout(resolve, 260));
      slowAlphaState.set("settled");
      throw new Error(`alpha late session failure ${ALPHA_TOKEN}`);
    }
    return origListSessions(envId);
  };

  const setup = async () => {
    await registry.init();
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7481,
      useTls: false,
      code: "invite-alpha",
      deviceLabel: "Test Alpha",
    });
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7482,
      useTls: false,
      code: "invite-beta",
      deviceLabel: "Test Beta",
    });
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7483,
      useTls: false,
      code: "invite-proto",
      deviceLabel: "Test Proto",
    });
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7484,
      useTls: false,
      code: "invite-auth",
      deviceLabel: "Test Auth",
    });
    targetEnvId.set("env-alpha");
    status.set("ready");
  };

  void setup().catch((error) => {
    status.set(`error:${error instanceof Error ? error.message : String(error)}`);
  });

  const triggerAlphaSlowSession = () => {
    slowAlphaSession.set(true);
    slowAlphaState.set("armed");
  };

  return (
    <View class="flex-1 gap-2 bg-background p-3">
      <View class="flex-row flex-wrap items-center gap-1.5">
        <Text testID="fixture-status" class="text-xs font-mono">
          {status()}
        </Text>
        <Text testID="fixture-pairing-count" class="text-xs font-mono">
          pair:{pairingOpenedCount()}
        </Text>
        <Text testID="fixture-slow-alpha" class="text-xs font-mono">
          slow:{slowAlphaState()}
        </Text>
        <Button testID="fixture-env-none" onPress={() => targetEnvId.set(null)}>
          <Text class="text-xs">None</Text>
        </Button>
        <Button testID="fixture-env-alpha" onPress={() => targetEnvId.set("env-alpha")}>
          <Text class="text-xs">Alpha</Text>
        </Button>
        <Button testID="fixture-env-beta" onPress={() => targetEnvId.set("env-beta")}>
          <Text class="text-xs">Beta</Text>
        </Button>
        <Button testID="fixture-env-proto" onPress={() => targetEnvId.set("env-proto")}>
          <Text class="text-xs">Proto</Text>
        </Button>
        <Button testID="fixture-env-auth" onPress={() => targetEnvId.set("env-auth")}>
          <Text class="text-xs">Auth</Text>
        </Button>
        <Button testID="fixture-arm-slow-alpha" onPress={triggerAlphaSlowSession}>
          <Text class="text-xs">Arm Slow Alpha</Text>
        </Button>
      </View>

      <Scroll class="flex-1">
        <View class="pb-8">
          <ConnectionDiagnostics
            registry={registry}
            environmentId={targetEnvId()}
            onOpenPairing={() => pairingOpenedCount.update((count) => count + 1)}
          />
        </View>
      </Scroll>
    </View>
  );
}

mount(ConnectionDiagnosticsFixture);
