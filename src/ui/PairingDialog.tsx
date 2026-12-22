import type { Accessor } from "nsh";
import { computed, platform, Scroll, signal, Text, View } from "nsh";
import { Dialog, Switch } from "nsh/base";

import type { ClientRegistry, SavedEnvironment } from "../runtime";
import {
  connectionMeta,
  describeError,
  describePairingError,
  formatHostPort,
} from "./logic";
import { UiBadge, UiButton, UiErrorBanner, UiField } from "./primitives";

export interface PairingDialogProps {
  registry: ClientRegistry;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function PairingDialog(props: PairingDialogProps) {
  const host = signal("127.0.0.1");
  const port = signal("7319");
  const useTls = signal(false);
  const code = signal("");
  const deviceLabel = signal(`mmq-studio (${platform.os})`);
  const busy = signal(false);
  const error = signal<string | null>(null);

  const environments = computed(() => props.registry.environments());

  const useLoopback = () => {
    host.set("127.0.0.1");
    port.set("7319");
    useTls.set(false);
    error.set(null);
  };

  const submit = async () => {
    if (busy()) return;
    busy.set(true);
    error.set(null);
    try {
      const parsedPort = Number(port().trim());
      await props.registry.pairAndConnect({
        host: host(),
        port: parsedPort,
        useTls: useTls(),
        code: code().trim(),
        deviceLabel: deviceLabel().trim(),
        deviceOs: platform.os,
        deviceType: platform.idiom,
      });
      code.set("");
      props.onOpenChange(false);
    } catch (pairingError) {
      error.set(describePairingError(pairingError, host(), port(), useTls()));
    } finally {
      busy.set(false);
    }
  };

  return (
    <Dialog
      open={props.open}
      animation="fade"
      role="dialog"
      accessibilityLabel="Pair a server"
      onOpenChange={({ open }) => props.onOpenChange(open)}
      backdropClass="bg-black/40"
      class="m-auto w-full max-w-2xl rounded-xl border border-border bg-card text-card-foreground shadow-xl"
    >
      <View class="gap-3 p-5">
        <View class="flex-row items-start gap-3">
          <View class="flex-1 gap-1 min-w-0">
            <Text class="text-lg font-semibold text-foreground">Pair a server</Text>
            <Text class="text-xs text-muted-foreground">
              Connect directly to mmq-server by IP address and one-time invite code. No cloud account or relay is
              used.
            </Text>
          </View>
          <UiButton
            variant="ghost"
            size="sm"
            label="Close"
            accessibilityLabel="Close pairing dialog"
            onPress={() => props.onOpenChange(false)}
            testID="pairing-close"
          />
        </View>

        <View class="flex-row flex-wrap items-center gap-2">
          <UiButton
            variant="secondary"
            size="sm"
            label="Use loopback (127.0.0.1:7319)"
            onPress={useLoopback}
            testID="pairing-use-loopback"
          />
          <Text class="text-xs text-muted-foreground">Same-machine mmq-server quick start</Text>
        </View>

        <View class="flex-row flex-wrap items-start gap-3">
          <View class="flex-1 min-w-0">
            <UiField
              label="Host IP or address"
              value={host()}
              onChange={host.set}
              placeholder="127.0.0.1"
              testID="pairing-host"
            />
          </View>
          <View class="w-24">
            <UiField
              label="Port"
              value={port()}
              onChange={port.set}
              placeholder="7319"
              testID="pairing-port"
            />
          </View>
        </View>

        <View class="flex-row flex-wrap items-center justify-between gap-3">
          <View class="flex-row items-center gap-2">
            <Switch
              checked={useTls()}
              onChange={({ checked }) => useTls.set(checked)}
              accessibilityLabel="Use TLS"
              trackClass="h-5 w-9 rounded-full border border-border bg-muted transition-colors checked:border-primary checked:bg-primary"
              thumbClass="size-4 rounded-full bg-background shadow-sm translate-x-0.5 checked:translate-x-4 transition-transform"
            />
            <Text class="text-xs text-muted-foreground">Use TLS (https / wss)</Text>
          </View>
          <Text class="text-xs text-muted-foreground">
            {`Target: ${useTls() ? "https" : "http"}://${host().trim() || "?"}:${port().trim() || "?"}`}
          </Text>
        </View>

        <View class="flex-row flex-wrap items-start gap-3">
          <View class="flex-1 min-w-0">
            <UiField
              label="Pairing code"
              value={code()}
              onChange={code.set}
              placeholder="One-time invite code from the host"
              masked
              testID="pairing-code"
              onSubmit={() => void submit()}
            />
          </View>
          <View class="flex-1 min-w-0">
            <UiField
              label="Device label"
              value={deviceLabel()}
              onChange={deviceLabel.set}
              placeholder="My desktop"
              testID="pairing-device-label"
              onSubmit={() => void submit()}
            />
          </View>
        </View>

        <UiErrorBanner message={error()} />

        <View class="flex-row items-center gap-2">
          <UiButton
            variant="primary"
            size="md"
            label={busy() ? "Pairing…" : "Pair and connect"}
            busy={busy()}
            disabled={busy()}
            onPress={() => void submit()}
            testID="pairing-submit"
          />
          <Text class="flex-1 text-xs text-muted-foreground">
            The host must be reachable from this device and have an unexpired invite.
          </Text>
        </View>

        <View class="border-t border-border pt-3 gap-2">
          <View class="flex-row items-center gap-2">
            <Text class="flex-1 text-sm font-medium text-foreground">Paired environments</Text>
            <Text class="text-xs text-muted-foreground">{`${environments().length} saved`}</Text>
          </View>
          <If
            when={environments().length === 0}
            else={
              <Scroll style={{ maxHeight: 176 }} contentClass="gap-2 pr-1">
                <Each of={environments()} key={(saved) => saved.environmentId}>
                  {(saved) => (
                    <EnvironmentRow
                      registry={props.registry}
                      saved={saved}
                      onUse={() => props.onOpenChange(false)}
                    />
                  )}
                </Each>
              </Scroll>
            }
          >
            <Text class="text-xs text-muted-foreground">
              No servers paired yet. Use loopback or enter the host address and invite code above.
            </Text>
          </If>
        </View>
      </View>
    </Dialog>
  );
}

interface EnvironmentRowProps {
  registry: ClientRegistry;
  saved: Accessor<SavedEnvironment>;
  onUse: () => void;
}

function EnvironmentRow(props: EnvironmentRowProps) {
  const busy = signal(false);
  const rowError = signal<string | null>(null);

  const connection = computed(() => props.registry.getConnection(props.saved().environmentId));
  const connectionState = computed(
    () => connection()?.store.connectionState() ?? "disconnected",
  );
  const lastError = computed(() => connection()?.store.lastError() ?? null);
  const isActive = computed(
    () => props.registry.activeEnvironmentId() === props.saved().environmentId,
  );
  const meta = computed(() => connectionMeta(connectionState()));

  const useEnvironment = () => {
    props.registry.selectEnvironment(props.saved().environmentId);
    props.onUse();
  };

  const reconnect = () => {
    rowError.set(null);
    props.registry.retryEnvironment(props.saved().environmentId);
  };

  const forget = async () => {
    if (busy()) return;
    busy.set(true);
    rowError.set(null);
    try {
      await props.registry.forgetEnvironment(props.saved().environmentId);
    } catch (forgetError) {
      rowError.set(describeError(forgetError));
    } finally {
      busy.set(false);
    }
  };

  return (
    <View class="gap-2 rounded-lg border border-border bg-background p-3">
      <View class="flex-row items-center gap-2">
        <View class="flex-1 min-w-0 gap-0.5">
          <View class="flex-row items-center gap-2">
            <Text class="text-sm font-medium text-foreground truncate">
              {props.saved().displayName}
            </Text>
            <If when={isActive()}>
              <UiBadge label="Active" tone="accent" />
            </If>
          </View>
          <Text class="text-xs text-muted-foreground truncate">
            {formatHostPort(props.saved())}
          </Text>
        </View>
        <UiBadge label={meta().label} tone={meta().tone} />
      </View>

      <If when={lastError()}>
        {(message) => (
          <Text class="text-xs text-red-700 dark:text-red-300 select-text">{message()}</Text>
        )}
      </If>

      <If when={connectionState() === "auth_error"}>
        <Text class="text-xs text-amber-700 dark:text-amber-300">
          This device session was rejected or revoked. Forget the server and pair again with a fresh invite
          code.
        </Text>
      </If>

      <View class="flex-row flex-wrap items-center gap-2">
        <If when={!isActive()}>
          <UiButton
            size="xs"
            variant="primary"
            label="Use this server"
            onPress={useEnvironment}
          />
        </If>
        <UiButton
          size="xs"
          variant="secondary"
          label="Reconnect"
          disabled={connectionState() === "auth_error"}
          onPress={reconnect}
        />
        <UiButton
          size="xs"
          variant="ghost"
          label={busy() ? "Forgetting…" : "Forget"}
          disabled={busy()}
          onPress={() => void forget()}
        />
      </View>

      <UiErrorBanner message={rowError()} />
    </View>
  );
}
