import { mount, signal, Text, View } from "nsh";
import type { EnvironmentId, SecretProviderInfo } from "../../contracts";
import type { ClientRegistry } from "../../runtime";
import { UiButton } from "../primitives";
import { SecretsSection } from "./SecretsSection";

function Fixture() {
  const id = signal("server-a" as EnvironmentId);
  const last = signal("none");
  const registry = {
    hasSessionScope: () => true,
    getConnection: (environmentId: EnvironmentId) => ({ store: { activeRoute: () => null }, saved: { environmentId, serverPublicKey: "test" } }),
  } as unknown as ClientRegistry;
  const keyring: SecretProviderInfo = {
    id: "keyring",
    kind: "keyring",
    displayName: "OS Keyring",
    capabilities: { read: true, write: true, delete: true },
    health: "unavailable",
    referenceSyntax: ["secret://keyring/<key>"],
  };
  return (
    <View class="flex-1 gap-4">
      <UiButton label="Switch" testID="switch" onPress={() => id.set("server-b" as EnvironmentId)} />
      <Text testID="operation">{last()}</Text>
      <SecretsSection
        environmentId={id()}
        registry={registry}
        request={async (saved, op) => {
          last.set(`${saved.environmentId} ${op.action}`);
          if (op.action === "list") return [keyring];
          if (op.action === "probe") return [{ ...keyring, health: "available" }];
          return [];
        }}
      />
    </View>
  );
}

mount(Fixture);
