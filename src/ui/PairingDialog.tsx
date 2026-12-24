import type { Accessor } from "nsh";
import { computed, effect, platform, Scroll, signal, Text, View } from "nsh";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  CardContent,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  Input,
  Select,
  Separator,
  Spinner,
  Switch,
  Tabs,
  TabsList,
  TabsTrigger,
  toast,
} from "nsh-shadcn";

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

function statusBadgeProps(tone: ReturnType<typeof connectionMeta>["tone"]): {
  variant: "secondary" | "destructive" | "outline";
  class?: string;
} {
  if (tone === "success") {
    return {
      variant: "outline",
      class:
        "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
    };
  }
  if (tone === "danger") {
    return { variant: "destructive" };
  }
  if (tone === "warning") {
    return {
      variant: "outline",
      class:
        "border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-300",
    };
  }
  if (tone === "info" || tone === "accent") {
    return {
      variant: "outline",
      class: "border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300",
    };
  }
  return { variant: "secondary" };
}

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
      toast.success(`Paired with ${record.peerName}.`);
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
        toast.success(`Removed ${link.peerName}.`);
      } else {
        peerError.set(`Removed ${link.peerName} locally. Remote sign-out was not confirmed. Revoke this session on ${link.peerName}.`);
        toast.warning(`Removed ${link.peerName} locally.`, {
          description: "Remote sign-out was not confirmed.",
        });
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
      toast.success("Server paired and connected.");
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
      onOpenChange={({ open }) => props.onOpenChange(open)}
    >
      <DialogContent
        showCloseButton={false}
        class="sm:max-w-2xl p-0 gap-0 overflow-hidden bg-card text-card-foreground"
      >
        <View class="relative p-5 pb-3">
          <DialogHeader class="pr-8">
            <DialogTitle text="Pair a server" />
            <DialogDescription text="Connect directly to cgear-server by IP address and one-time invite code. No cloud account or relay is used." />
          </DialogHeader>
          <Button
            variant="ghost"
            size="icon-sm"
            icon="x"
            accessibilityLabel="Close pairing dialog"
            onPress={() => props.onOpenChange(false)}
            testID="pairing-close"
            class="absolute top-3.5 right-4 text-muted-foreground hover:text-foreground"
          />
        </View>

        <View class="px-5">
          <Tabs
            orientation="horizontal"
            value={section()}
            onValueChange={({ value }) => {
              if (value === "pair" || value === "peer-links") {
                section.set(value);
              }
            }}
          >
            <TabsList class="w-full" accessibilityLabel="Pairing sections">
              <TabsTrigger
                value="pair"
                label="Pair server"
                testID="pairing-tab-pair"
                class="flex-1"
              />
              <TabsTrigger
                value="peer-links"
                label="Peer links"
                testID="pairing-tab-peer-links"
                class="flex-1"
              />
            </TabsList>
          </Tabs>
        </View>

        <Scroll style={{ maxHeight: 620 }} contentClass="gap-3 p-5 pt-3.5">
          <If when={section() === "pair"}>
            <View class="flex-row flex-wrap items-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                label="Use loopback (127.0.0.1:7319)"
                onPress={useLoopback}
                testID="pairing-use-loopback"
              />
              <Text class="text-xs text-muted-foreground">
                Same-machine cgear-server quick start
              </Text>
            </View>

            <FieldGroup class="gap-3">
              <View class="flex-row flex-wrap items-start gap-3">
                <Field class="flex-1 min-w-0 gap-1.5">
                  <FieldLabel label="Host IP or address" />
                  <Input
                    value={host()}
                    onChange={({ value }) => host.set(value)}
                    placeholder="127.0.0.1"
                    accessibilityLabel="Host IP or address"
                    testID="pairing-host"
                  />
                </Field>
                <Field class="w-28 shrink-0 gap-1.5">
                  <FieldLabel label="Port" />
                  <Input
                    value={port()}
                    onChange={({ value }) => port.set(value)}
                    placeholder="7319"
                    accessibilityLabel="Port"
                    testID="pairing-port"
                  />
                </Field>
              </View>

              <View class="flex-row flex-wrap items-center justify-between gap-3 rounded-md border border-border bg-muted/30 px-3 py-2">
                <View class="flex-row items-center gap-2.5">
                  <Switch
                    checked={useTls()}
                    onCheckedChange={({ checked }) => useTls.set(checked)}
                    accessibilityLabel="Use TLS"
                  />
                  <Text class="text-sm font-medium text-foreground">
                    Use TLS (https / wss)
                  </Text>
                </View>
                <Badge
                  variant="outline"
                  label={`${useTls() ? "https" : "http"}://${host().trim() || "?"}:${port().trim() || "?"}`}
                />
              </View>

              <View class="flex-row flex-wrap items-start gap-3">
                <Field class="flex-1 min-w-0 gap-1.5">
                  <FieldLabel label="Pairing code" />
                  <Input
                    type="password"
                    value={code()}
                    onChange={({ value }) => handleCodeChange(value)}
                    placeholder="One-time invite code or pasted invite JSON"
                    accessibilityLabel="Pairing code"
                    onSubmit={() => void submit()}
                    testID="pairing-code"
                  />
                </Field>
                <Field class="flex-1 min-w-0 gap-1.5">
                  <FieldLabel label="Device label" />
                  <Input
                    value={deviceLabel()}
                    onChange={({ value }) => deviceLabel.set(value)}
                    placeholder="My desktop"
                    accessibilityLabel="Device label"
                    onSubmit={() => void submit()}
                    testID="pairing-device-label"
                  />
                </Field>
              </View>

              <Field class="gap-1.5">
                <FieldLabel label="Server public key (optional)" />
                <Input
                  value={serverPublicKey()}
                  onChange={({ value }) => serverPublicKey.set(value)}
                  placeholder="X25519 key from invite JSON to pin E2E transport"
                  accessibilityLabel="Server public key"
                  onSubmit={() => void submit()}
                  testID="pairing-server-public-key"
                />
                <FieldDescription label="Pin the server's X25519 public key from the invite payload for E2E transport." />
              </Field>
            </FieldGroup>

            <If when={error() !== null}>
              <Alert variant="destructive" icon="circle-alert">
                <AlertDescription description={error()} />
              </Alert>
            </If>

            <View class="flex-row flex-wrap items-center gap-3">
              <Button
                variant="default"
                label={busy() ? "Pairing…" : "Pair and connect"}
                disabled={busy()}
                leading={busy() ? <Spinner class="size-4" /> : undefined}
                onPress={() => void submit()}
                testID="pairing-submit"
              />
              <Text class="flex-1 min-w-0 text-xs text-muted-foreground">
                {props.registry.credentialStorageCapability.protection === "plaintext"
                  ? props.registry.credentialStorageCapability.reason
                  : "The host must be reachable and have an unexpired invite."}
              </Text>
            </View>

            <Separator />

            <View class="gap-2.5">
              <View class="flex-row items-center gap-2">
                <Text class="flex-1 text-sm font-semibold text-foreground">
                  Paired environments
                </Text>
                <Badge
                  variant="secondary"
                  label={`${environments().length} saved`}
                />
              </View>
              <If
                when={environments().length === 0}
                else={
                  <View class="gap-2.5">
                    <Each of={environments()} key={(saved) => saved.environmentId}>
                      {(saved) => (
                        <EnvironmentRow
                          registry={props.registry}
                          saved={saved}
                          onUse={() => props.onOpenChange(false)}
                        />
                      )}
                    </Each>
                  </View>
                }
              >
                <Empty class="gap-2 rounded-lg border border-dashed border-border p-4 md:p-4">
                  <EmptyHeader class="gap-1.5">
                    <EmptyMedia variant="icon" icon="cloud" class="mb-0" />
                    <EmptyTitle title="No servers paired yet" />
                    <EmptyDescription description="Use loopback or enter the host address and invite code above." />
                  </EmptyHeader>
                </Empty>
              </If>
            </View>
          </If>

          <If when={section() === "peer-links"}>
            <View class="gap-4">
              <View class="flex-row items-center gap-3">
                <View class="flex-1 min-w-0 gap-0.5">
                  <Text class="text-sm font-semibold text-foreground">Peer links</Text>
                  <Text class="text-xs text-muted-foreground">
                    {activeEnvironment() !== null
                      ? `Pair another cgear-server with ${activeEnvironment()?.displayName ?? ""}`
                      : "Select or pair an environment first."}
                  </Text>
                </View>
                <Button
                  size="sm"
                  variant="outline"
                  label={peerLinksLoading() ? "Refreshing…" : "Refresh"}
                  disabled={peerLinksLoading()}
                  leading={
                    peerLinksLoading() ? <Spinner class="size-3.5" /> : undefined
                  }
                  onPress={() => {
                    const env = props.registry.activeEnvironmentId();
                    if (env !== null) void loadPeerLinks(env);
                  }}
                  testID="peer-links-refresh"
                />
              </View>

              <If when={peerLinksError() !== null}>
                <Alert variant="destructive" icon="circle-alert">
                  <AlertDescription description={peerLinksError()} />
                </Alert>
              </If>
              <If when={peerError() !== null}>
                <Alert variant="destructive" icon="circle-alert">
                  <AlertDescription description={peerError()} />
                </Alert>
              </If>
              <If when={peerSuccess() !== null}>
                <Alert
                  icon="circle-check"
                  class="border-emerald-500/30 bg-emerald-500/10 text-emerald-900 dark:text-emerald-100"
                >
                  <AlertDescription
                    description={peerSuccess()}
                    class="text-emerald-800 dark:text-emerald-200"
                  />
                </Alert>
              </If>

              <View class="gap-2">
                <View class="flex-row items-center gap-2">
                  <Text class="text-xs font-medium text-muted-foreground">
                    {`Linked servers (${peerLinks().length})`}
                  </Text>
                </View>
                <If when={peerLinks().length === 0}>
                  <Empty class="rounded-lg border border-dashed border-border py-5">
                    <EmptyHeader>
                      <EmptyTitle title="No peer links yet" />
                      <EmptyDescription description="Pair another server below to enable thread handoffs." />
                    </EmptyHeader>
                  </Empty>
                </If>
                <If when={peerLinks().length > 0}>
                  <Scroll style={{ maxHeight: 180 }} contentClass="gap-2 pr-1">
                    <Each of={peerLinks()} key={(link) => link.id}>
                      {(link) => (
                        <Card class="py-3 gap-0">
                          <CardContent class="px-4 flex-row items-center gap-3">
                            <View class="flex-1 min-w-0 gap-0.5">
                              <View class="flex-row items-center gap-2">
                                <Text class="text-sm font-medium text-foreground truncate">
                                  {link().peerName}
                                </Text>
                                <Badge
                                  label={
                                    link().revokedAt !== undefined ? "Revoked" : "Active"
                                  }
                                  variant={
                                    link().revokedAt !== undefined ? "secondary" : "outline"
                                  }
                                  class={
                                    link().revokedAt !== undefined
                                      ? undefined
                                      : "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                                  }
                                />
                              </View>
                              <Text class="text-xs text-muted-foreground truncate">
                                {link().peerBaseUrl}
                              </Text>
                              <Text class="text-xs text-muted-foreground truncate">
                                {`Max permission: ${runtimeModeLabel(link().maxRuntimeMode)} · ${link().accessTokenHint}`}
                              </Text>
                            </View>
                            <Button
                              size="sm"
                              variant="destructive"
                              label={revokingId() === link().id ? "Revoking…" : "Revoke"}
                              disabled={
                                revokingId() !== null || link().revokedAt !== undefined
                              }
                              leading={
                                revokingId() === link().id ? (
                                  <Spinner class="size-3.5" />
                                ) : undefined
                              }
                              onPress={() => void revokePeerLink(link())}
                              testID={`peer-revoke-${link().id}`}
                            />
                          </CardContent>
                        </Card>
                      )}
                    </Each>
                  </Scroll>
                </If>
              </View>

              <Card class="py-4 gap-3">
                <CardContent class="px-4 gap-3">
                  <Text class="text-sm font-semibold text-foreground">
                    Pair a peer link
                  </Text>
                  <FieldGroup class="gap-3">
                    <View class="flex-row flex-wrap items-start gap-3">
                      <Field class="flex-1 min-w-0">
                        <FieldLabel label="Peer host" />
                        <Input
                          value={peerHost()}
                          onChange={({ value }) => peerHost.set(value)}
                          placeholder="127.0.0.1"
                          accessibilityLabel="Peer host"
                          testID="peer-host"
                        />
                      </Field>
                      <Field class="w-28 shrink-0">
                        <FieldLabel label="Port" />
                        <Input
                          value={peerPort()}
                          onChange={({ value }) => peerPort.set(value)}
                          placeholder="7319"
                          accessibilityLabel="Peer port"
                          testID="peer-port"
                        />
                      </Field>
                    </View>
                    <View class="flex-row flex-wrap items-start gap-3">
                      <Field class="flex-1 min-w-0">
                        <FieldLabel label="Pairing code" />
                        <Input
                          type="password"
                          value={peerCode()}
                          onChange={({ value }) => peerCode.set(value)}
                          placeholder="One-time invite from the peer"
                          accessibilityLabel="Peer pairing code"
                          onSubmit={() => void pairPeer()}
                          testID="peer-code"
                        />
                      </Field>
                      <Field class="flex-1 min-w-0">
                        <FieldLabel label="Label (optional)" />
                        <Input
                          value={peerLabel()}
                          onChange={({ value }) => peerLabel.set(value)}
                          placeholder="Peer display name"
                          accessibilityLabel="Peer label"
                          testID="peer-label"
                        />
                      </Field>
                    </View>
                    <View class="flex-row flex-wrap items-center justify-between gap-3">
                      <Field class="flex-1 min-w-0">
                        <FieldLabel label="Maximum permission" />
                        <Select
                          items={PEER_MODE_ITEMS}
                          value={peerMode()}
                          onValueChange={({ value }) => {
                            if (
                              value !== null &&
                              RUNTIME_MODES.includes(value as RuntimeMode)
                            ) {
                              peerMode.set(value as RuntimeMode);
                            }
                          }}
                          accessibilityLabel="Maximum permission for peer link"
                          class="w-full"
                        />
                      </Field>
                      <View class="flex-row items-center gap-2 pt-5">
                        <Switch
                          checked={peerUseTls()}
                          onCheckedChange={({ checked }) => peerUseTls.set(checked)}
                          accessibilityLabel="Use TLS for peer link"
                        />
                        <Text class="text-sm text-foreground">Use TLS</Text>
                      </View>
                    </View>
                  </FieldGroup>
                  <View class="flex-row flex-wrap items-center gap-3 pt-1">
                    <Button
                      variant="default"
                      label={peerBusy() ? "Pairing peer…" : "Pair peer"}
                      disabled={
                        peerBusy() || props.registry.activeEnvironmentId() === null
                      }
                      leading={peerBusy() ? <Spinner class="size-4" /> : undefined}
                      onPress={() => void pairPeer()}
                      testID="peer-pair-submit"
                    />
                    <Text class="flex-1 min-w-0 text-xs text-muted-foreground">
                      Links this environment with another cgear-server. Revoke a link at
                      any time.
                    </Text>
                  </View>
                </CardContent>
              </Card>
            </View>
          </If>
        </Scroll>
      </DialogContent>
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
    <Card class="py-3.5 gap-0">
      <CardContent class="px-4 gap-2.5">
        <View class="flex-row items-center gap-2">
          <View class="flex-1 min-w-0 gap-0.5">
            <View class="flex-row items-center gap-2">
              <Text class="text-sm font-medium text-foreground truncate">
                {props.saved().displayName}
              </Text>
              <If when={isActive()}>
                <Badge label="Active" variant="default" />
              </If>
            </View>
            <Text class="text-xs text-muted-foreground truncate">
              {formatHostPort(props.saved())}
            </Text>
          </View>
          <Badge
            label={meta().label}
            variant={statusBadgeProps(meta().tone).variant}
            class={statusBadgeProps(meta().tone).class}
          />
        </View>

        <If when={lastError()}>
          {(message) => (
            <Text class="text-xs text-destructive select-text">{message()}</Text>
          )}
        </If>

        <If when={connectionState() === "auth_error"}>
          <Alert
            icon="triangle-alert"
            class="border-amber-500/30 bg-amber-500/10 text-amber-900 dark:text-amber-100 py-2"
          >
            <AlertDescription
              description="This device session was rejected or revoked. Forget the server and pair again with a fresh invite code."
              class="text-xs text-amber-800 dark:text-amber-200"
            />
          </Alert>
        </If>

        <View class="flex-row flex-wrap items-center gap-2">
          <If when={!isActive()}>
            <Button size="sm" variant="default" label="Use this server" onPress={useEnvironment} />
          </If>
          <Button
            size="sm"
            variant="outline"
            label="Reconnect"
            disabled={connectionState() === "auth_error"}
            onPress={reconnect}
          />
          <Button
            size="sm"
            variant="ghost"
            label={busy() ? "Forgetting…" : "Forget"}
            disabled={busy()}
            onPress={() => void forget()}
          />
        </View>

        <If when={rowError() !== null}>
          <Alert variant="destructive" icon="circle-alert" class="py-2">
            <AlertDescription description={rowError()} class="text-xs" />
          </Alert>
        </If>
      </CardContent>
    </Card>
  );
}
