import { routeTarget } from "../../runtime/routes";
import { computed, effect, linkedSignal, Text, View } from "nsh";
import { Badge, Card, CardContent, CardDescription, CardHeader, CardTitle, FieldLabel, Input, Separator } from "nsh-shadcn";
import type { EnvironmentId, SecretProviderInfo } from "../../contracts";
import type { ClientRegistry } from "../../runtime";
import { UiIcon } from "../icons";
import { UiButton } from "../primitives";
import { runSecretOperation, validKeyringKey, type SecretOperation } from "./secretProviders";

interface SecretsSectionProps {
  registry: ClientRegistry;
  environmentId: EnvironmentId | null;
  request?: typeof runSecretOperation;
}

export function SecretsSection(props: SecretsSectionProps) {
  // Discard the draft synchronously whenever the selected server changes.
  const scoped = <T,>(initial: T) => linkedSignal(() => {
    void props.environmentId;
    return initial;
  });
  const providers = scoped<SecretProviderInfo[]>([]);
  const key = scoped("");
  const secret = scoped("");
  const busy = scoped(false);
  const confirming = scoped(false);
  const message = scoped("");
  let generation = 0;
  const canManage = computed(() => props.registry.hasSessionScope(props.environmentId, "access:write"));
  const canWrite = computed(() =>
    canManage() &&
    providers().some((item) => item.kind === "keyring" && item.capabilities.write),
  );

  const run = async (operation: SecretOperation) => {
    const id = props.environmentId;
    if (id === null) return;
    if (operation.action === "store" || operation.action === "delete") secret.set("");
    const connection = props.registry.getConnection(id);
    const saved = connection?.saved;
    const route = connection?.store.activeRoute();
    if (!saved?.serverPublicKey) {
      message.set("Connect to this server with a pinned key to manage secrets.");
      return;
    }
    const current = ++generation;
    busy.set(true);
    confirming.set(false);
    message.set("");
    try {
      const result = await (props.request ?? runSecretOperation)(route ? { ...saved, ...routeTarget(route) } : saved, operation);
      if (current !== generation) return;
      switch (operation.action) {
        case "list":
          providers.set(result);
          break;
        case "probe":
          providers.update((rows) => rows.map((item) => item.id === operation.id ? result[0] : item));
          break;
        case "store":
          message.set(`Stored. Use secret://keyring/${operation.entry.key} in a provider variable.`);
          break;
        case "delete":
          message.set("Deleted from this server’s keyring.");
          key.set("");
          break;
      }
    } catch {
      if (current === generation) message.set("Request failed. Check access and unlock the secret manager on this server.");
    } finally {
      if (current === generation) busy.set(false);
    }
  };

  effect(() => {
    const id = props.environmentId;
    const current = ++generation;
    if (id !== null) {
      void Promise.resolve().then(() => {
        if (generation === current) void run({ action: "list" });
      });
    }
    return () => { generation++; };
  });

  return (
    <Card class="gap-0 border border-border/50 bg-card/50 shadow-none" testID="settings-secret-providers">
      <CardHeader class="pb-4">
        <CardTitle title="Secret providers" />
        <CardDescription description="In Providers, set an environment variable such as API_KEY=secret://keyring/api-key. Each new process reads the current value on this server." />
      </CardHeader>
      <CardContent class="gap-4">
        <If when={props.environmentId === null}>
          <Text class="text-sm text-muted-foreground">Select one server to manage secret providers.</Text>
        </If>
        <If when={providers().length === 0 && props.environmentId !== null}>
          <UiButton variant="secondary" size="sm" label={busy() ? "Checking providers…" : "Retry"}
            disabled={busy()} onPress={() => void run({ action: "list" })} />
        </If>
        <Each of={providers()} key={(item) => item.id}>
          {(item) => (
            <View class="gap-1.5">
              <View class="flex-row items-center gap-2">
                <UiIcon name="keyRound" class="size-4 text-muted-foreground" />
                <Text class="text-sm font-medium text-foreground">{item().displayName}</Text>
                <Badge variant={item().health === "available" ? "secondary" : "outline"}
                  label={item().health === "available" ? "Available" : "Unavailable"} />
                <View class="flex-1" />
                <UiButton variant="secondary" size="sm" label="Probe" disabled={busy() || !canManage()}
                  testID={`secret-probe-${item().id}`} onPress={() => void run({ action: "probe", id: item().id })} />
              </View>
              <Text class="font-mono text-xs text-muted-foreground">{item().referenceSyntax.join("\n")}</Text>
            </View>
          )}
        </Each>
        <If when={canWrite()}>
          <Separator />
          <FieldLabel label="OS keyring on this server" />
          <Input value={key()} disabled={busy()} placeholder="Key name, e.g. api-key" testID="keyring-name"
            onChange={({ value }) => { key.set(value); confirming.set(false); message.set(""); }} />
          <If when={key() !== "" && !validKeyringKey(key())}>
            <Text class="text-xs text-destructive">Use up to 120 letters, digits, underscores, dots or hyphens. Start with a letter, digit or underscore.</Text>
          </If>
          <Input type="password" value={secret()} disabled={busy()} placeholder="Secret value (write only)"
            testID="keyring-value" onChange={({ value }) => { secret.set(value); confirming.set(false); }} />
          <View class="flex-row flex-wrap gap-2">
            <UiButton variant="primary" label="Store or replace" testID="keyring-store"
              disabled={busy() || !validKeyringKey(key()) || !secret()}
              onPress={() => void run({ action: "store", entry: { key: key(), secret: secret() } })} />
            <UiButton variant="danger" label={confirming() ? "Confirm delete" : "Delete"} testID="keyring-delete"
              disabled={busy() || !validKeyringKey(key())}
              onPress={() => confirming() ? void run({ action: "delete", key: key() }) : confirming.set(true)} />
            <If when={confirming()}>
              <UiButton variant="ghost" label="Cancel" onPress={() => confirming.set(false)} />
            </If>
          </View>
        </If>
        <If when={message() !== ""}>
          <Text class="text-sm text-muted-foreground">{message()}</Text>
        </If>
      </CardContent>
    </Card>
  );
}
