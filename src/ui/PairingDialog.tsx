import type { Accessor } from "nsh";
import { computed, effect, platform, Scroll, signal, Text, View } from "nsh";
import { Dialog, Select, Switch, Tab, Tabs } from "nsh/base";

import type { PeerLinkRecord, RuntimeMode } from "../contracts";
import type { ClientRegistry, SavedEnvironment } from "../runtime";
import {
  RUNTIME_MODES,
  connectionMeta,
  describeError,
  describePairingError,
  formatHostPort,
  parsePairingPayload,
  runtimeModeLabel,
} from "./logic";
import { SelectTrigger, UiBadge, UiButton, UiErrorBanner, UiField } from "./primitives";

const PEER_MODE_ITEMS = RUNTIME_MODES.map((mode) => ({
  value: mode,
  title: runtimeModeLabel(mode),
}));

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
  const serverPublicKey = signal("");
  const deviceLabel = signal(`c-gear (${platform.os})`);
  const busy = signal(false);
  const error = signal<string | null>(null);
  const section = signal<"pair" | "peer-links">("pair");

  const environments = computed(() => props.registry.environments());
  const activeEnvironment = computed(() => {
    const id = props.registry.activeEnvironmentId();
    if (id === null) return null;
    return environments().find((entry) => entry.environmentId === id) ?? null;
  });
  const activeStore = computed(() => props.registry.activeStore());
  const peerLinks = computed(() => activeStore()?.peerLinks() ?? []);

  const peerHost = signal("127.0.0.1");
  const peerPort = signal("7319");
  const peerUseTls = signal(false);
  const peerCode = signal("");
  const peerLabel = signal("");
  const peerMode = signal<RuntimeMode>("approval-required");
  const peerBusy = signal(false);
  const peerError = signal<string | null>(null);
  const peerSuccess = signal<string | null>(null);
  const peerLinksError = signal<string | null>(null);
  const peerLinksLoading = signal(false);
  const revokingId = signal<string | null>(null);
  let peerLinksGeneration = 0;

  const loadPeerLinks = async (env: string) => {
    const mine = ++peerLinksGeneration;
    peerLinksLoading.set(true);
    peerLinksError.set(null);
    try {
      await props.registry.refreshPeerLinks(env);
    } catch (fetchError) {
      if (mine !== peerLinksGeneration) return;
      peerLinksError.set(describeError(fetchError));
    } finally {
      if (mine === peerLinksGeneration) peerLinksLoading.set(false);
    }
  };

  effect(() => {
    if (!props.open || section() !== "peer-links") return;
    const env = props.registry.activeEnvironmentId();
    if (env === null) return;
    void loadPeerLinks(env);
  });

  const pairPeer = async () => {
    if (peerBusy()) return;
    const env = props.registry.activeEnvironmentId();
    if (env === null) {
      peerError.set("Select an active environment first.");
      return;
    }
    const hostValue = peerHost().trim();
    const portValue = Number(peerPort().trim());
    const codeValue = peerCode().trim();
    if (hostValue === "") {
      peerError.set("Peer host is required.");
      return;
    }
    if (!Number.isInteger(portValue) || portValue < 1 || portValue > 65535) {
      peerError.set("Peer port must be an integer between 1 and 65535.");
      return;
    }
    if (codeValue === "") {
      peerError.set("Peer pairing code is required.");
      return;
    }
    const labelValue = peerLabel().trim();
    peerBusy.set(true);
    peerError.set(null);
    peerSuccess.set(null);
    try {
      const record = await props.registry.pairPeerLink(env, {
        host: hostValue,
        port: portValue,
        code: codeValue,
        maxRuntimeMode: peerMode(),
        ...(peerUseTls() ? { useTls: true } : {}),
        ...(labelValue !== "" ? { label: labelValue } : {}),
      });
      peerCode.set("");
      peerLabel.set("");
      peerSuccess.set(`Paired with ${record.peerName}.`);
    } catch (pairError) {
      peerError.set(describeError(pairError));
    } finally {
      peerBusy.set(false);
    }
  };

  const revokePeerLink = async (link: PeerLinkRecord) => {
    const env = props.registry.activeEnvironmentId();
    if (env === null || revokingId() !== null) return;
    revokingId.set(link.id);
    peerError.set(null);
    peerSuccess.set(null);
    try {
      const result = await props.registry.revokePeerLink(env, link.id);
      if (props.registry.activeEnvironmentId() !== env) return;
      if (result.endedThere) {
        peerSuccess.set(`Removed ${link.peerName} and ended the remote session.`);
      } else {
        peerError.set(`Removed ${link.peerName} locally. Remote sign-out was not confirmed. Revoke this session on ${link.peerName}.`);
      }
    } catch (revokeError) {
      peerError.set(describeError(revokeError));
    } finally {
      revokingId.set(null);
    }
  };

  const useLoopback = () => {
    host.set("127.0.0.1");
    port.set("7319");
    useTls.set(false);
    error.set(null);
  };

  const applyPairingPayload = (value: string): boolean => {
    const parsed = parsePairingPayload(value);
    if (parsed === null) return false;
    if (parsed.host !== undefined) host.set(parsed.host);
    if (parsed.port !== undefined) port.set(String(parsed.port));
    if (parsed.useTls !== undefined) useTls.set(parsed.useTls);
    if (parsed.code !== undefined) code.set(parsed.code);
    if (parsed.serverPublicKey !== undefined) serverPublicKey.set(parsed.serverPublicKey);
    error.set(null);
    return true;
  };

  const handleCodeChange = (value: string) => {
    if (!applyPairingPayload(value)) {
      code.set(value);
    }
  };

  const submit = async () => {
    if (busy()) return;
    busy.set(true);
    error.set(null);
    try {
      applyPairingPayload(code());
      const parsedPort = Number(port().trim());
      const trimmedServerPublicKey = serverPublicKey().trim();
      await props.registry.pairAndConnect({
        host: host(),
        port: parsedPort,
        useTls: useTls(),
        code: code().trim(),
        deviceLabel: deviceLabel().trim(),
        deviceOs: platform.os,
        deviceType: platform.idiom,
        ...(trimmedServerPublicKey !== "" ? { serverPublicKey: trimmedServerPublicKey } : {}),
      });
      code.set("");
      serverPublicKey.set("");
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
              Connect directly to cgear-server by IP address and one-time invite code. No cloud account or relay is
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

        <Tabs
          orientation="horizontal"
          class="flex-row items-center gap-1 border-b border-border pb-1"
          accessibilityLabel="Pairing sections"
        >
          <Tab
            selected={section() === "pair"}
            onPress={() => section.set("pair")}
            testID="pairing-tab-pair"
            class="rounded-md px-2.5 py-1 hover:bg-accent"
            classList={{ "bg-primary/10": section() === "pair" }}
          >
            <Text class="text-xs font-medium text-foreground">Pair server</Text>
          </Tab>
          <Tab
            selected={section() === "peer-links"}
            onPress={() => section.set("peer-links")}
            testID="pairing-tab-peer-links"
            class="rounded-md px-2.5 py-1 hover:bg-accent"
            classList={{ "bg-primary/10": section() === "peer-links" }}
          >
            <Text class="text-xs font-medium text-foreground">Peer links</Text>
          </Tab>
        </Tabs>

        <If when={section() === "pair"}>
        <View class="flex-row flex-wrap items-center gap-2">
          <UiButton
            variant="secondary"
            size="sm"
            label="Use loopback (127.0.0.1:7319)"
            onPress={useLoopback}
            testID="pairing-use-loopback"
          />
          <Text class="text-xs text-muted-foreground">Same-machine cgear-server quick start</Text>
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
              onChange={handleCodeChange}
              placeholder="One-time invite code or pasted invite JSON"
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

        <UiField
          label="Server public key (optional)"
          value={serverPublicKey()}
          onChange={serverPublicKey.set}
          placeholder="X25519 key from invite JSON to pin E2E transport"
          testID="pairing-server-public-key"
          onSubmit={() => void submit()}
        />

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
            {props.registry.credentialStorageCapability.protection === "plaintext"
              ? props.registry.credentialStorageCapability.reason
              : "The host must be reachable and have an unexpired invite."}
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
        </If>

        <If when={section() === "peer-links"}>
          <View class="gap-3">
            <View class="flex-row items-center gap-2">
              <View class="flex-1 min-w-0 gap-0.5">
                <Text class="text-sm font-medium text-foreground">Peer links</Text>
                <Text class="text-xs text-muted-foreground">
                  {activeEnvironment() !== null
                    ? `Pair another cgear-server with ${activeEnvironment()?.displayName ?? ""}`
                    : "Select or pair an environment first."}
                </Text>
              </View>
              <UiButton
                size="xs"
                variant="secondary"
                label={peerLinksLoading() ? "Refreshing…" : "Refresh"}
                disabled={peerLinksLoading()}
                onPress={() => {
                  const env = props.registry.activeEnvironmentId();
                  if (env !== null) void loadPeerLinks(env);
                }}
                testID="peer-links-refresh"
              />
            </View>

            <UiErrorBanner message={peerLinksError()} />
            <UiErrorBanner message={peerError()} />
            <UiErrorBanner message={peerSuccess()} tone="success" />

            <View class="gap-1.5">
              <Text class="text-xs font-medium text-muted-foreground">
                {`Linked servers (${peerLinks().length})`}
              </Text>
              <If when={peerLinks().length === 0}>
                <Text class="text-xs text-muted-foreground">
                  No peer links yet. Pair another server below.
                </Text>
              </If>
              <If when={peerLinks().length > 0}>
                <Scroll style={{ maxHeight: 170 }} contentClass="gap-1.5 pr-1">
                  <Each of={peerLinks()} key={(link) => link.id}>
                    {(link) => (
                      <View class="flex-row items-center gap-2 rounded-md border border-border bg-background p-2">
                        <View class="flex-1 min-w-0 gap-0.5">
                          <View class="flex-row items-center gap-1.5">
                            <Text class="text-xs font-medium text-foreground truncate">
                              {link().peerName}
                            </Text>
                            <UiBadge
                              label={link().revokedAt !== undefined ? "Revoked" : "Active"}
                              tone={link().revokedAt !== undefined ? "neutral" : "success"}
                            />
                          </View>
                          <Text class="text-xs text-muted-foreground truncate">
                            {link().peerBaseUrl}
                          </Text>
                          <Text class="text-xs text-muted-foreground truncate">
                            {`Max permission: ${runtimeModeLabel(link().maxRuntimeMode)} · ${link().accessTokenHint}`}
                          </Text>
                        </View>
                        <UiButton
                          size="xs"
                          variant="danger"
                          label={revokingId() === link().id ? "Revoking…" : "Revoke"}
                          busy={revokingId() === link().id}
                          disabled={
                            revokingId() !== null || link().revokedAt !== undefined
                          }
                          onPress={() => void revokePeerLink(link())}
                          testID={`peer-revoke-${link().id}`}
                        />
                      </View>
                    )}
                  </Each>
                </Scroll>
              </If>
            </View>

            <View class="gap-2 rounded-md border border-border bg-background p-2.5">
              <Text class="text-sm font-medium text-foreground">Pair a peer link</Text>
              <View class="flex-row flex-wrap items-start gap-2">
                <View class="flex-1 min-w-0">
                  <UiField
                    label="Peer host"
                    value={peerHost()}
                    onChange={peerHost.set}
                    placeholder="127.0.0.1"
                    testID="peer-host"
                  />
                </View>
                <View class="w-24">
                  <UiField
                    label="Port"
                    value={peerPort()}
                    onChange={peerPort.set}
                    placeholder="7319"
                    testID="peer-port"
                  />
                </View>
              </View>
              <View class="flex-row flex-wrap items-start gap-2">
                <View class="flex-1 min-w-0">
                  <UiField
                    label="Pairing code"
                    value={peerCode()}
                    onChange={peerCode.set}
                    placeholder="One-time invite from the peer"
                    masked
                    testID="peer-code"
                    onSubmit={() => void pairPeer()}
                  />
                </View>
                <View class="flex-1 min-w-0">
                  <UiField
                    label="Label (optional)"
                    value={peerLabel()}
                    onChange={peerLabel.set}
                    placeholder="Peer display name"
                    testID="peer-label"
                  />
                </View>
              </View>
              <View class="flex-row flex-wrap items-center gap-3">
                <Select
                  items={PEER_MODE_ITEMS}
                  value={peerMode()}
                  onChange={({ value }) => {
                    if (value !== null && RUNTIME_MODES.includes(value as RuntimeMode)) {
                      peerMode.set(value as RuntimeMode);
                    }
                  }}
                  accessibilityLabel="Maximum permission for peer link"
                  trigger={
                    <SelectTrigger
                      label={`Max permission: ${runtimeModeLabel(peerMode())}`}
                      minWidth={168}
                      maxWidth={230}
                    />
                  }
                  popupClass="rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-md"
                  itemClass="rounded-md px-2 py-1.5 text-xs focus:bg-accent focus:text-accent-foreground disabled:opacity-50"
                />
                <View class="flex-row items-center gap-2">
                  <Switch
                    checked={peerUseTls()}
                    onChange={({ checked }) => peerUseTls.set(checked)}
                    accessibilityLabel="Use TLS for peer link"
                    trackClass="h-5 w-9 rounded-full border border-border bg-muted transition-colors checked:border-primary checked:bg-primary"
                    thumbClass="size-4 rounded-full bg-background shadow-sm translate-x-0.5 checked:translate-x-4 transition-transform"
                  />
                  <Text class="text-xs text-muted-foreground">Use TLS</Text>
                </View>
              </View>
              <View class="flex-row flex-wrap items-center gap-2">
                <UiButton
                  variant="primary"
                  size="sm"
                  label={peerBusy() ? "Pairing peer…" : "Pair peer"}
                  busy={peerBusy()}
                  disabled={peerBusy() || props.registry.activeEnvironmentId() === null}
                  onPress={() => void pairPeer()}
                  testID="peer-pair-submit"
                />
                <Text class="flex-1 text-xs text-muted-foreground">
                  Links this environment with another cgear-server. Revoke a link at any time.
                </Text>
              </View>
            </View>
          </View>
        </If>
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
